#!/usr/bin/env bash
set -euo pipefail
# Explicitly invoked lab dependency installer. Never start package-managed services.
source /etc/os-release
if [[ ${ID:-} != ubuntu || ${VERSION_CODENAME:-} != resolute ]]; then echo 'This installer is verified only for Ubuntu 26.04 (resolute).' >&2; exit 1; fi
if [[ $EUID != 0 ]]; then echo 'Run this installer as root inside Ubuntu WSL.' >&2; exit 1; fi
if [[ -e /usr/sbin/policy-rc.d ]]; then
  echo 'Existing policy-rc.d found; refusing to replace local service policy.' >&2
  exit 1
fi
source_file=$(mktemp /tmp/hotspot-lab-apt-XXXXXX.sources)
trap 'rm -f /usr/sbin/policy-rc.d "$source_file"' EXIT
cat > "$source_file" <<'SOURCES'
Types: deb
URIs: http://archive.ubuntu.com/ubuntu
Suites: resolute resolute-updates
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
SOURCES
apt_options=(-o "Dir::Etc::sourcelist=$source_file" -o 'Dir::Etc::sourceparts=-')
printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d
chmod 755 /usr/sbin/policy-rc.d
had_postgres=0; dpkg-query -W -f='${Status}' postgresql 2>/dev/null | grep -q "install ok installed" && had_postgres=1
had_radius=0; dpkg-query -W -f='${Status}' freeradius 2>/dev/null | grep -q "install ok installed" && had_radius=1
export DEBIAN_FRONTEND=noninteractive
apt-get "${apt_options[@]}" update -qq
apt-get "${apt_options[@]}" install -y --no-install-recommends postgresql freeradius freeradius-rest freeradius-utils nodejs

if [[ $had_postgres == 0 ]]; then systemctl disable postgresql.service || true; fi
if [[ $had_radius == 0 ]]; then systemctl disable freeradius.service || true; fi
