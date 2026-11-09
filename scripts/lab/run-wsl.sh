#!/usr/bin/env bash
set -euo pipefail
if [[ $EUID != 0 ]]; then echo 'Run as root inside Ubuntu WSL; only a disposable cluster is started.' >&2; exit 1; fi
repo=$(cd "$(dirname "$0")/../.." && pwd)
lab=$(mktemp -d /var/tmp/hotspot-billing-lab-XXXXXX)
lab_user=${SUDO_USER:-$(getent passwd 1000 | cut -d: -f1)}
if [[ -z "$lab_user" || "$lab_user" == root ]]; then echo 'A non-root UID 1000 or SUDO_USER is required for the lab cluster.' >&2; exit 1; fi
pgbin=$(find /usr/lib/postgresql -maxdepth 3 -name pg_ctl -printf '%h\n' | sort -V | tail -n 1)
bridge_pid=''
radius_pid=''
lab_succeeded=false
cleanup() {
  [[ -z "$radius_pid" ]] || kill "$radius_pid" 2>/dev/null || true
  [[ -z "$bridge_pid" ]] || kill "$bridge_pid" 2>/dev/null || true
  if [[ -f "$lab/pg/postmaster.pid" ]]; then runuser -u "$lab_user" -- "$pgbin/pg_ctl" -D "$lab/pg" -m immediate -w stop >/dev/null 2>&1 || true; fi
  printf '%s\n' "$lab_succeeded" > "$lab/result-state.txt"
  bash "$repo/scripts/lab/collect-evidence.sh" "$lab" || true
  echo "LAB artifacts retained at $lab (test credentials only; services stopped)."
}
trap cleanup EXIT
chown "$lab_user":"$lab_user" "$lab"
mkdir -p "$lab/log" "$lab/run"
chown -R "$lab_user":"$lab_user" "$lab/log" "$lab/run"
cd "$lab"
node "$repo/scripts/lab/check-ports.js"
runuser -u "$lab_user" -- "$pgbin/initdb" -D "$lab/pg" -U labuser -A trust --no-locale -E UTF8 > "$lab/initdb.log"
runuser -u "$lab_user" -- "$pgbin/pg_ctl" -D "$lab/pg" -o "-h 127.0.0.1 -p 15432 -k $lab" -l "$lab/postgres.log" -w start >/dev/null
createdb -h 127.0.0.1 -p 15432 -U labuser hotspot_integration_lab
node "$repo/scripts/lab/database-checks.js" > "$lab/database-checks.log" 2>&1 || { tail -n 35 "$lab/database-checks.log"; exit 1; }
grep -E '^PASS|DATABASE LAB' "$lab/database-checks.log"
node "$repo/scripts/lab/bridge-server.js" > "$lab/bridge.log" 2>&1 & bridge_pid=$!
for _ in $(seq 1 30); do if curl -fsS http://127.0.0.1:14000/health >/dev/null 2>&1; then break; fi; sleep 1; done
curl -fsS http://127.0.0.1:14000/health | grep -q '"lab":true'
kill -0 "$bridge_pid"
cp -a /etc/freeradius/3.0 "$lab/raddb"
# All removals are inside this newly generated temporary configuration copy.
find "$lab/raddb/sites-enabled" -mindepth 1 -maxdepth 1 -type l -delete
rm -f "$lab/raddb/mods-enabled/eap"
cp "$repo/deploy/freeradius/billing_rest.conf" "$lab/raddb/mods-available/billing_rest"
sed -i 's/127.0.0.1:4000/127.0.0.1:14000/g' "$lab/raddb/mods-available/billing_rest"
cp "$repo/deploy/freeradius/billing-site.conf" "$lab/raddb/sites-available/billing"
sed -i -e 's/port = 1812/port = 18120/' -e 's/port = 1813/port = 18130/' "$lab/raddb/sites-available/billing"
ln -s ../mods-available/billing_rest "$lab/raddb/mods-enabled/billing_rest"
ln -s ../sites-available/billing "$lab/raddb/sites-enabled/billing"
cat > "$lab/raddb/clients.conf" <<'CLIENT'
client lab {
    ipaddr = 127.0.0.1
    secret = lab-radius-shared-secret-123456789
    require_message_authenticator = yes
    virtual_server = billing
}
CLIENT
sed -i -E \
  -e "s@^raddbdir = .*@raddbdir = $lab/raddb@" \
  -e "s@^logdir = .*@logdir = $lab/log@" \
  -e "s@^run_dir = .*@run_dir = $lab/run@" \
  -e "s@^[[:space:]]*user = freerad@        user = $lab_user@" \
  -e "s@^[[:space:]]*group = freerad@        group = $lab_user@" "$lab/raddb/radiusd.conf"
chown -R "$lab_user":"$lab_user" "$lab/raddb"
export RADIUS_BRIDGE_TOKEN=lab-bridge-token-abcdefghijklmnopqrstuvwxyz-123456789
freeradius -d "$lab/raddb" -XC > "$lab/radius-validate.log" 2>&1 || { tail -n 45 "$lab/radius-validate.log"; exit 1; }
echo 'PASS installed FreeRADIUS configuration validation'
freeradius -d "$lab/raddb" -f > "$lab/radius.log" 2>&1 & radius_pid=$!
sleep 2
kill -0 "$radius_pid" || { tail -n 45 "$lab/radius.log"; exit 1; }
secret=lab-radius-shared-secret-123456789
send_auth() {
  local password=$1 expected=$2 method=${3:-User-Password}
  local tries=1
  if [[ "$expected" == Access-Accept ]]; then tries=5; fi
  for _ in $(seq 1 "$tries"); do
    printf 'User-Name = "lab-subscriber"\n%s = "%s"\nNAS-IP-Address = 127.0.0.1\nService-Type = Framed-User\nFramed-Protocol = PPP\nMessage-Authenticator = 0x00\n' "$method" "$password" |
      radclient -x -r 1 -t 2 127.0.0.1:18120 auth "$secret" > "$lab/auth-last.log" 2>&1 || true
    if grep -q "^Received $expected " "$lab/auth-last.log"; then break; fi
    sleep 1
  done
  grep -q "^Received $expected " "$lab/auth-last.log" || { cat "$lab/auth-last.log"; tail -n 35 "$lab/log/radius.log"; exit 1; }
  if [[ "$expected" == Access-Accept ]]; then
    class_value=$(sed -n 's/^[[:space:]]*Class = //p' "$lab/auth-last.log" | head -n 1)
    if [[ -z "$class_value" ]]; then echo 'Missing Class in Access-Accept' >&2; exit 1; fi
  fi
}
send_acct() {
  local type=$1 seconds=$2 octets=$3 gigawords=$4 expected=${5:-Accounting-Response}
  local session_name=${6:-packet-lab-session}
  local class_arg=${7:-${packet_class:-${class_value:-}}}
  local event_time=${8:-}
  local tries=1
  if [[ "$expected" == Accounting-Response ]]; then tries=5; fi
  for _ in $(seq 1 "$tries"); do
    { printf 'User-Name = "lab-subscriber"\nAcct-Session-Id = "%s"\nNAS-IP-Address = 127.0.0.1\nNAS-Port = 1\nAcct-Status-Type = %s\nAcct-Session-Time = %s\nAcct-Input-Octets = %s\nAcct-Input-Gigawords = %s\nAcct-Output-Octets = 500\n' "$session_name" "$type" "$seconds" "$octets" "$gigawords"
      if [[ -n "$class_arg" ]]; then printf 'Class = %s\n' "$class_arg"; fi
      if [[ -n "$event_time" ]]; then printf 'Event-Timestamp = %s\n' "$event_time"; fi
    } |
      radclient -x -r 1 -t 2 127.0.0.1:18130 acct "$secret" > "$lab/acct-last.log" 2>&1 || true
    if grep -q "$expected" "$lab/acct-last.log"; then return 0; fi
    sleep 1
  done
  cat "$lab/acct-last.log"; tail -n 40 "$lab/log/radius.log"; exit 1
}
send_auth lab-access-password Access-Accept
echo 'PASS real PAP Access-Accept'
send_auth lab-access-password Access-Reject
echo 'PASS second correct-password login rejected while first slot is reserved'
send_auth incorrect-password Access-Reject
echo 'PASS real PAP wrong-password rejection'
count=$(psql -h 127.0.0.1 -p 15432 -U labuser -d hotspot_integration_lab -Atc "SELECT COUNT(*) FROM radius_login_reservations WHERE claimed_session_id IS NULL AND expires_at > NOW()")
[[ "$count" == 1 ]] || { echo 'Failed authentication consumed a reservation'; exit 1; }
send_acct Start 0 0 0 Accounting-Response pap-auth-session "$class_value"
send_acct Stop 1 0 0 Accounting-Response pap-auth-session "$class_value"
send_auth lab-access-password Access-Accept CHAP-Password
echo 'PASS real CHAP Access-Accept after Stop releases the slot'
packet_class=$class_value
send_acct Start 0 0 0
send_acct Interim-Update 300 100 1
send_acct Interim-Update 300 100 1
send_acct Stop 600 200 1
send_acct Interim-Update 300 100 1
node "$repo/scripts/lab/verify-packets.js"
psql -h 127.0.0.1 -p 15432 -U labuser -d hotspot_integration_lab -c "UPDATE subscriber_services SET status = 'SUSPENDED' WHERE service_reference = 'lab-line'" >/dev/null
send_auth lab-access-password Access-Reject
echo 'PASS suspended service denied by real FreeRADIUS'
psql -h 127.0.0.1 -p 15432 -U labuser -d hotspot_integration_lab -c "UPDATE subscriber_services SET status = 'ACTIVE' WHERE service_reference = 'lab-line'" >/dev/null
runuser -u "$lab_user" -- "$pgbin/pg_ctl" -D "$lab/pg" -m fast -w stop >/dev/null
send_auth lab-access-password Access-Reject
send_acct Stop 600 200 1 'No reply'
echo 'PASS DB outage rejects authorization and does not acknowledge accounting'
runuser -u "$lab_user" -- "$pgbin/pg_ctl" -D "$lab/pg" -o "-h 127.0.0.1 -p 15432 -k $lab" -l "$lab/postgres.log" -w start >/dev/null
send_auth lab-access-password Access-Accept
send_acct Start 0 0 0 Accounting-Response recovery-session "$class_value"
send_acct Stop 1 0 0 Accounting-Response recovery-session "$class_value"
send_acct Stop 600 200 1
kill "$bridge_pid"; wait "$bridge_pid" || true; bridge_pid=''
send_auth lab-access-password Access-Reject
send_acct Stop 600 200 1 'No reply'
echo 'PASS API outage rejects authorization and does not acknowledge accounting'
node "$repo/scripts/lab/bridge-server.js" > "$lab/bridge-restart.log" 2>&1 & bridge_pid=$!
for _ in $(seq 1 20); do if curl -fsS http://127.0.0.1:14000/health >/dev/null 2>&1; then break; fi; sleep 1; done
send_auth lab-access-password Access-Accept
send_acct Start 0 0 0 Accounting-Response final-session "$class_value"
send_acct Stop 1 0 0 Accounting-Response final-session "$class_value"
send_acct Stop 600 200 1
node "$repo/scripts/lab/verify-packets.js"
echo 'PASS API/database recovery permits authentication and accounting replay'
send_nas_event() {
  printf 'NAS-IP-Address = 127.0.0.1\nAcct-Status-Type = %s\nEvent-Timestamp = %s\n' "$1" "$2" |
    radclient -x -r 1 -t 2 127.0.0.1:18130 acct "$secret" > "$lab/nas-last.log" 2>&1 || true
  grep -q Accounting-Response "$lab/nas-last.log" || { cat "$lab/nas-last.log"; tail -n 35 "$lab/log/radius.log"; exit 1; }
}
send_auth lab-access-password Access-Accept
old_class=$class_value
send_acct Start 0 0 0 Accounting-Response reboot-session "$old_class"
sleep 2
shutdown_time=$(date +%s)
send_nas_event Accounting-Off "$shutdown_time"
send_auth lab-access-password Access-Reject
sleep 1
send_nas_event Accounting-On "$(date +%s)"
send_auth lab-access-password Access-Accept
new_class=$class_value
send_acct Start 0 0 0 Accounting-Response reboot-session "$new_class"
send_acct Interim-Update 1 50 0 Accounting-Response reboot-session "$old_class"
count=$(psql -h 127.0.0.1 -p 15432 -U labuser -d hotspot_integration_lab -Atc "SELECT COUNT(*) FROM radius_sessions WHERE session_id = 'reboot-session' AND stopped_at IS NULL")
[[ "$count" == 1 ]] || { echo 'Reboot session history merged incorrectly'; exit 1; }
send_acct Stop 1 50 0 Accounting-Response reboot-session "$new_class"
send_nas_event Accounting-Off "$shutdown_time"
send_auth lab-access-password Access-Accept
send_acct Start 0 0 0 Accounting-Response reboot-final "$class_value"
send_acct Stop 1 0 0 Accounting-Response reboot-final "$class_value"
echo 'PASS real timestamped Accounting-Off/On recovery, reused IDs and delayed shutdown replay'

# Account hashing uses the project's Windows native bcrypt build.
# Database targets remain the loopback-only disposable cluster.
win_node='/mnt/c/Program Files/nodejs/node.exe'
[[ -x "$win_node" ]] || { echo 'Windows Node.js is required for tenant account checks'; exit 1; }
"$win_node" "$(wslpath -w "$repo/scripts/lab/tenant-checks.js")" > "$lab/tenant-checks.log" 2>&1 || { tail -n 45 "$lab/tenant-checks.log"; exit 1; }
grep -E '^PASS|TENANT LAB' "$lab/tenant-checks.log"

lab_succeeded=true
echo 'INTEGRATION LAB PASSED (no MikroTik router used)'
