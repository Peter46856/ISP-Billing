#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
lab=${1:?Pass the completed temporary lab directory}
case "$lab" in /tmp/hotspot-billing-lab-*|/var/tmp/hotspot-billing-lab-*) ;; *) echo 'Expected an isolated lab directory.' >&2; exit 1;; esac
out="$repo/artifacts/integration-lab-2026-11-02"
mkdir -p "$out"
for name in database-checks radius-validate tenant-checks; do
  if [[ -f "$lab/$name.log" ]]; then cp "$lab/$name.log" "$out/$name.log"; fi
done
if [[ -f "$lab/log/radius.log" ]]; then cp "$lab/log/radius.log" "$out/radius-runtime.log"; fi
for name in result-state.txt auth-last.log acct-last.log; do
  if [[ -f "$lab/$name" ]]; then cp "$lab/$name" "$out/$name"; fi
done
bash -n "$repo/scripts/lab/run-wsl.sh"
bash -n "$repo/scripts/lab/install-wsl.sh"
echo 'Saved database checks, configuration validation, and runtime logs.'
