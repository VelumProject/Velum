#!/usr/bin/env bash
# Velum production infra on one Ubuntu host: Redis, a Postgres role/db, SeaweedFS (S3 API). All bound to localhost.
# Secrets are generated here and written to /etc/velum/*.env (mode 600); they are never printed.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

# --- Redis (localhost only)
if ! command -v redis-server >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq redis-server >/dev/null
fi
sed -i 's/^bind .*/bind 127.0.0.1 ::1/; s/^supervised .*/supervised systemd/' /etc/redis/redis.conf
systemctl enable redis-server >/dev/null 2>&1
systemctl restart redis-server
echo "redis: $(redis-cli ping)"

install -d -m 700 /etc/velum

# --- Postgres: dedicated role + database
if [ ! -f /etc/velum/db.env ]; then
  DBPASS="$(openssl rand -hex 24)"
  if ! sudo -u postgres psql -qtAc "select 1 from pg_roles where rolname = 'velum'" | grep -q 1; then
    sudo -u postgres psql -q -v pw="$DBPASS" <<'SQL'
create role velum login password :'pw';
SQL
  else
    sudo -u postgres psql -q -v pw="$DBPASS" <<'SQL'
alter role velum password :'pw';
SQL
  fi
  if ! sudo -u postgres psql -qtAc "select 1 from pg_database where datname = 'velum'" | grep -q 1; then
    sudo -u postgres createdb -O velum velum
  fi
  umask 077
  echo "DATABASE_URL=postgres://velum:${DBPASS}@127.0.0.1:5432/velum" > /etc/velum/db.env
fi
echo "postgres db: $(sudo -u postgres psql -qtAc "select datname from pg_database where datname = 'velum'")"

# --- SeaweedFS with the S3 API on 127.0.0.1:8485
mkdir -p /opt/velum/bin /var/lib/velum/s3
if [ ! -x /opt/velum/bin/weed ]; then
  curl -sSL https://github.com/seaweedfs/seaweedfs/releases/download/4.56/linux_amd64.tar.gz | tar -xz -C /opt/velum/bin weed
fi
echo "seaweedfs: $(/opt/velum/bin/weed version | head -1)"
if [ ! -f /etc/velum/s3.env ]; then
  AK="velum$(openssl rand -hex 4)"
  SK="$(openssl rand -hex 24)"
  umask 077
  printf '{"identities":[{"name":"velum","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write","List","Tagging"]}]}\n' "$AK" "$SK" > /etc/velum/s3.json
  printf 'S3_ENDPOINT=http://127.0.0.1:8485\nS3_BUCKET=media\nS3_REGION=us-east-1\nS3_ACCESS_KEY_ID=%s\nS3_SECRET_ACCESS_KEY=%s\nS3_SSE=none\n' "$AK" "$SK" > /etc/velum/s3.env
fi
cat > /etc/systemd/system/velum-s3.service <<'UNIT'
[Unit]
Description=Velum object storage (SeaweedFS, S3 API on 127.0.0.1:8485)
After=network.target

[Service]
ExecStart=/opt/velum/bin/weed server -ip=127.0.0.1 -ip.bind=127.0.0.1 -dir=/var/lib/velum/s3 -master.port=9483 -volume.port=8483 -filer -filer.port=8484 -s3 -s3.port=8485 -s3.config=/etc/velum/s3.json -volume.max=0
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable velum-s3 >/dev/null 2>&1
systemctl restart velum-s3
for _ in $(seq 1 30); do
  if curl -s -o /dev/null http://127.0.0.1:8485/; then break; fi
  sleep 2
done
echo "s3: $(systemctl is-active velum-s3), http $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8485/)"
