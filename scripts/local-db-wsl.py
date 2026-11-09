"""Start a dedicated persistent development PostgreSQL cluster; config arrives via stdin."""
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys

config = json.load(sys.stdin)
if config.get('host') not in ('localhost', '127.0.0.1') or str(config.get('port')) != '5433' or config.get('database') != 'hotspot_billing' or config.get('user') != 'hotspot_admin':
    sys.exit('This local setup only supports hotspot_admin/hotspot_billing on localhost:5433.')
if not config.get('password'):
    sys.exit('DB_PASSWORD is required.')
account = pwd.getpwuid(1000)
base = Path('/var/lib/hotspot-billing-local')
data = base / 'postgresql'
base.mkdir(mode=0o700, exist_ok=True)
os.chown(base, account.pw_uid, account.pw_gid)
os.chmod(base, 0o700)
pg_config = shutil.which('pg_config')
if not pg_config:
    sys.exit('Install the documented WSL PostgreSQL tooling first.')
bindir = subprocess.check_output([pg_config, '--bindir'], text=True).strip()
def run(args, **kwargs):
    return subprocess.run(['runuser', '-u', account.pw_name, '--', *args], cwd='/var/tmp', check=True, **kwargs)
if not (data / 'PG_VERSION').exists():
    run([bindir + '/initdb', '-D', str(data), '--auth-local=trust', '--auth-host=scram-sha-256'], stdout=subprocess.DEVNULL)
status = subprocess.run(['runuser', '-u', account.pw_name, '--', bindir + '/pg_ctl', '-D', str(data), 'status'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
if status.returncode:
    run([bindir + '/pg_ctl', '-D', str(data), '-l', str(base / 'postgres.log'), '-o', f'-h 127.0.0.1 -p 5433 -k {base}', '-w', 'start'], stdout=subprocess.DEVNULL)
psql = [bindir + '/psql', '-X', '-v', 'ON_ERROR_STOP=1', '-h', str(base), '-p', '5433', '-U', account.pw_name, '-d', 'postgres']
roles = run(psql + ['-Atc', "SELECT 1 FROM pg_roles WHERE rolname = 'hotspot_admin'"], capture_output=True, text=True).stdout.strip()
if not roles:
    password = config['password'].replace("'", "''")
    run(psql, input="CREATE ROLE hotspot_admin LOGIN PASSWORD '" + password + "';", text=True, stdout=subprocess.DEVNULL)
databases = run(psql + ['-Atc', "SELECT 1 FROM pg_database WHERE datname = 'hotspot_billing'"], capture_output=True, text=True).stdout.strip()
if not databases:
    run(psql, input='CREATE DATABASE hotspot_billing OWNER hotspot_admin;', text=True, stdout=subprocess.DEVNULL)
print('Persistent local PostgreSQL is running on port 5433; existing credentials and databases were preserved.')
print('Data directory: ' + str(data))
