#!/usr/bin/env bash
# Point runvelum.xyz at the production release and stop the demo stack. Run as root on the VPS.
# Reversible: the previous Caddyfile is kept as /etc/caddy/Caddyfile.bak-<time>-pre-prod, and
# `systemctl start velum-stack velum-web` brings the demo back.
set -euo pipefail
CF=/etc/caddy/Caddyfile
cp "$CF" "$CF.bak-$(date +%Y%m%d-%H%M%S)-pre-prod"

# replace the runvelum.xyz site block (from its line to the matching closing brace) with the production one
python3 - "$CF" <<'PY'
import re, sys
path = sys.argv[1]
src = open(path).read()
new = """runvelum.xyz {
	encode zstd gzip
	# production: built web app + same-origin API (/api) and OpenAI-compatible gateway (/v1)
	handle /api/* {
		reverse_proxy 127.0.0.1:8481
	}
	handle /v1/* {
		reverse_proxy 127.0.0.1:8480 {
			flush_interval -1
		}
	}
	handle {
		root * /opt/velum/current/apps/web/dist
		try_files {path} /index.html
		file_server
	}
}"""
m = re.search(r"^runvelum\.xyz \{\n.*?^\}", src, flags=re.S | re.M)
if not m:
    sys.exit("runvelum.xyz block not found")
open(path, "w").write(src[: m.start()] + new + src[m.end():])
PY

caddy validate --config "$CF" --adapter caddyfile
systemctl reload caddy
systemctl disable --now velum-web velum-stack >/dev/null 2>&1 || true
echo "runvelum.xyz now serves the production release; demo stack stopped"
