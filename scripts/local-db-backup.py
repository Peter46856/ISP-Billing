"""Create a private pre-platform backup of the fixed local project database."""
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tempfile

account = pwd.getpwuid(1000)
base = Path('/var/lib/hotspot-billing-local')
if not (base / 'postgresql' / 'PG_VERSION').exists():
    raise SystemExit('Start the persistent local database first.')
bindir = subprocess.check_output([shutil.which('pg_config'), '--bindir'], text=True).strip()
fd, filename = tempfile.mkstemp(prefix='before-platform-', suffix='.dump', dir=base)
os.close(fd)
os.chown(filename, account.pw_uid, account.pw_gid)
subprocess.run(['runuser', '-u', account.pw_name, '--', bindir + '/pg_dump', '-h', str(base), '-p', '5433', '-U', account.pw_name,
                '-d', 'hotspot_billing', '-Fc', '-f', filename], check=True, cwd='/var/tmp')
print('Private pre-platform backup: ' + filename)
