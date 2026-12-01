#!/usr/bin/env bash
# Add or replace one pooled upstream API key for Velum, then re-seed and restart.
# Usage (as root on the VPS):  bash set-provider-key.sh google
# The key is read from a hidden prompt: it is not echoed, not passed on the command line, and not kept in shell history.
set -euo pipefail
PROVIDER="${1:?usage: set-provider-key.sh <nvidia|google|anthropic>}"
case "$PROVIDER" in nvidia|google|anthropic) ;; *) echo "unknown provider: $PROVIDER" >&2; exit 1 ;; esac
F=/etc/velum/operator.env

read -r -s -p "Paste the $PROVIDER API key (hidden): " KEY; echo
[ -n "$KEY" ] || { echo "empty key, nothing changed"; exit 1; }

# merge into the PROVIDER_KEYS JSON (single-quoted line), keeping other providers such as "local"
KEY="$KEY" PROVIDER="$PROVIDER" python3 - "$F" <<'PY'
import json, os, re, sys
path = sys.argv[1]
lines = open(path).read().splitlines()
cur = {}
for l in lines:
    m = re.match(r"^PROVIDER_KEYS='(.*)'$", l)
    if m:
        cur = json.loads(m.group(1))
cur[os.environ["PROVIDER"]] = [os.environ["KEY"]]
new = "PROVIDER_KEYS='" + json.dumps(cur, separators=(",", ":")) + "'"
out = [l for l in lines if not l.startswith("PROVIDER_KEYS=")] + [new]
open(path, "w").write("\n".join(out) + "\n")
print("providers with keys:", ", ".join(sorted(cur)))
PY
unset KEY
chown root:velum "$F"; chmod 640 "$F"

cd /opt/velum/current
set -a; . /etc/velum/velum.env; . /etc/velum/db.env; . /etc/velum/s3.env; . "$F"; set +a
PATH=/opt/velum/node/bin:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@12.23.0 --filter @gw/seed run seed 2>&1 | tail -1
for s in api gateway worker scheduler; do systemctl restart "velum@$s"; done
sleep 10
for s in api gateway worker scheduler; do echo "velum@$s: $(systemctl is-active velum@$s)"; done
echo "models live: $(curl -s http://127.0.0.1:8481/api/status | python3 -c 'import json,sys; print(", ".join(str(m.get("id") or m.get("model") or m) for m in json.load(sys.stdin).get("models", [])))')"
