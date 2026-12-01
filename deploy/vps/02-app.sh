#!/usr/bin/env bash
# Velum production release on one host. Usage (as root): 02-app.sh <release-id> <path-to-source-tarball>
#   - unpacks the release to /opt/velum/releases/<id>, installs exact deps, builds the web app
#   - creates /etc/velum/velum.env once (fresh KMS master key + HMAC pepper, never printed)
#   - creates the S3 bucket, runs migrations and the production seed (no mock models, no demo data)
#   - (re)starts velum@api, velum@gateway, velum@worker, velum@scheduler
# Nothing public changes here: Caddy is switched separately (03-switch.sh).
set -euo pipefail
REL="$1"
SRC_TGZ="$2"
NODE=/opt/velum/node/bin
export PATH="$NODE:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true

DIR="/opt/velum/releases/$REL"
mkdir -p "$DIR"
tar -xzf "$SRC_TGZ" -C "$DIR" --strip-components=1
cd "$DIR"
corepack pnpm@12.23.0 install --frozen-lockfile >/dev/null
echo "deps installed"

# production web build: no dev wallet / devstack helpers (they exist only in the Vite dev server)
rm -f apps/web/public/devstack.json
(cd apps/web && VITE_BRAND_NAME=Velum VITE_BRAND_TICKER=VELUM "$DIR/apps/web/node_modules/.bin/vite" build >/dev/null)
echo "web built: $(du -sh apps/web/dist | cut -f1)"

# --- environment (created once; later releases only update BUILD_SHA)
if [ ! -f /etc/velum/velum.env ]; then
  umask 077
  cat > /etc/velum/velum.env <<EOF
NODE_ENV=production
LOG_LEVEL=info
BUILD_SHA=$REL
BRAND_NAME=Velum
BRAND_TICKER=VELUM
API_KEY_PREFIX=velum
KMS_PROVIDER=local
KMS_LOCAL_MASTER_KEY=$(openssl rand -base64 32)
HMAC_PEPPER=$(openssl rand -base64 32)
REDIS_URL=redis://127.0.0.1:6379
SIWE_DOMAIN=runvelum.xyz
APP_ORIGINS=https://runvelum.xyz
COOKIE_SECURE=true
TRUST_PROXY=1
ANON_CREDITS=true
SEED_PROFILE=production
SEED_DEMO=false
EOF
  cat > /etc/velum/operator.env <<'EOF'
# Filled in by the operator (Velum owner). Keep this file private (chmod 600).
#
# Pooled upstream AI keys, JSON: {"anthropic":["sk-ant-..."]}
# PROVIDER_KEYS=
#
# Admin wallet(s) allowed into /admin, comma separated <address>:<role>, e.g. 0xYourWallet:owner
# ADMIN_BOOTSTRAP=
#
# Chains, JSON array. Example for one chain:
# CHAINS=[{"chainId":<id>,"name":"Robinhood Chain","rpcUrls":["https://<rpc>"],"confirmations":12,"blockTimeMs":250}]
EOF
  chmod 600 /etc/velum/operator.env
fi
sed -i "s/^BUILD_SHA=.*/BUILD_SHA=$REL/" /etc/velum/velum.env

# load env for the one-shot steps below (values stay in this process only)
set -a
. /etc/velum/velum.env
. /etc/velum/db.env
. /etc/velum/s3.env
. /etc/velum/operator.env
set +a

# --- S3 bucket
node --input-type=module -e "
import { S3Client, CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
const s3 = new S3Client({ endpoint: process.env.S3_ENDPOINT, region: process.env.S3_REGION, forcePathStyle: true,
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY } });
try { await s3.send(new HeadBucketCommand({ Bucket: process.env.S3_BUCKET })); console.log('bucket exists'); }
catch { await s3.send(new CreateBucketCommand({ Bucket: process.env.S3_BUCKET })); console.log('bucket created'); }
"

# --- database
corepack pnpm@12.23.0 --filter @gw/db run migrate 2>&1 | tail -1
corepack pnpm@12.23.0 --filter @gw/seed run seed 2>&1 | tail -2

# --- per-service settings
printf 'API_PORT=8481\nMETRICS_PORT=9471\n' > /etc/velum/api.env
printf 'GATEWAY_PORT=8480\nMETRICS_PORT=9472\n' > /etc/velum/gateway.env
printf 'METRICS_PORT=9473\n' > /etc/velum/worker.env
printf 'METRICS_PORT=9474\n' > /etc/velum/scheduler.env
chmod 600 /etc/velum/*.env

id velum >/dev/null 2>&1 || useradd --system --home /opt/velum --shell /usr/sbin/nologin velum
chown -R root:velum /etc/velum && chmod 750 /etc/velum && chmod 640 /etc/velum/*.env /etc/velum/s3.json
ln -sfn "$DIR" /opt/velum/current

cat > /etc/systemd/system/velum@.service <<'UNIT'
[Unit]
Description=Velum %i (production)
After=network.target postgresql.service redis-server.service velum-s3.service

[Service]
User=velum
Group=velum
WorkingDirectory=/opt/velum/current/apps/%i
Environment=PATH=/opt/velum/node/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=/etc/velum/velum.env
EnvironmentFile=/etc/velum/db.env
EnvironmentFile=/etc/velum/s3.env
EnvironmentFile=/etc/velum/operator.env
EnvironmentFile=/etc/velum/%i.env
ExecStart=/opt/velum/current/node_modules/.bin/tsx src/main.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
for s in api gateway worker scheduler; do systemctl enable "velum@$s" >/dev/null 2>&1; systemctl restart "velum@$s"; done
sleep 8
for s in api gateway worker scheduler; do echo "velum@$s: $(systemctl is-active velum@$s)"; done
echo "api /api/status: $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8481/api/status)"
echo "gateway /v1/models: $(curl -s http://127.0.0.1:8480/v1/models | head -c 300)"
