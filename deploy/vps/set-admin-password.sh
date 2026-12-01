#!/usr/bin/env bash
# Create (or rotate) the Velum admin password: a random password, stored only as an scrypt hash in operator.env.
# The plain password is written once to /root/velum-admin-password.txt (root-only) and never printed.
# Usage (as root on the VPS): bash set-admin-password.sh [username]
set -euo pipefail
USERNAME="${1:-admin}"
F=/etc/velum/operator.env
OUT=/root/velum-admin-password.txt

umask 077
PASSWORD="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)"
HASH="$(cd /opt/velum/current/apps/api && PW="$PASSWORD" /opt/velum/node/bin/node --input-type=module -e "
import { hashAdminPassword } from '@gw/auth';
process.stdout.write(await hashAdminPassword(process.env.PW));
" 2>/dev/null || true)"
if [ -z "$HASH" ]; then
  # fallback without the workspace import: same format as hashAdminPassword (scrypt N=32768 r=8 p=1, 32-byte key)
  HASH="$(PW="$PASSWORD" /opt/velum/node/bin/node -e "
const c = require('node:crypto'); const salt = c.randomBytes(16);
const h = c.scryptSync(process.env.PW, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
process.stdout.write(['scrypt', 32768, 8, 1, salt.toString('base64'), h.toString('base64')].join('\$'));
")"
fi
case "$HASH" in scrypt\$*) ;; *) echo "hashing failed" >&2; exit 1 ;; esac

grep -v -e '^ADMIN_PASSWORD_USER=' -e '^ADMIN_PASSWORD_HASH=' "$F" > "$F.tmp" || true
printf "ADMIN_PASSWORD_USER='%s'\nADMIN_PASSWORD_HASH='%s'\n" "$USERNAME" "$HASH" >> "$F.tmp"
mv "$F.tmp" "$F"
chown root:velum "$F"; chmod 640 "$F"

printf 'Velum admin (https://runvelum.xyz/admin)\nusername: %s\npassword: %s\n\nAfter the password you must also enter a TOTP code: the first sign-in shows a secret to add to an authenticator app.\nDelete this file once the password is in your password manager:  rm %s\n' "$USERNAME" "$PASSWORD" "$OUT" > "$OUT"
chmod 600 "$OUT"
unset PASSWORD

systemctl restart velum@api
sleep 8
echo "velum@api: $(systemctl is-active velum@api)"
echo "password sign-in enabled: $(curl -s http://127.0.0.1:8481/api/admin/auth/methods)"
echo "credentials saved to $OUT (root only). Read it with:  cat $OUT"
