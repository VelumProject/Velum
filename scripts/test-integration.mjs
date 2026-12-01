#!/usr/bin/env node
// Full test suite against REAL services: starts Postgres 16, Redis 7 and an S3 server with Testcontainers
// (images pinned by digest from docker/images.lock.json), exports TEST_DATABASE_URL / TEST_REDIS_URL /
// TEST_S3_*, runs `turbo run test --force`, and always tears the containers down.
// Needs a Docker-compatible runtime. Usage: pnpm test:integration [extra turbo args]
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GenericContainer, Wait } from 'testcontainers';

const root = fileURLToPath(new URL('..', import.meta.url));
const lock = JSON.parse(readFileSync(root + 'docker/images.lock.json', 'utf8'));
const pinned = (ref) => {
  if (!lock[ref]) throw new Error(`${ref} is not in docker/images.lock.json (run pnpm images:pin)`);
  return `${ref}@${lock[ref]}`;
};

const started = [];
async function main() {
  const pg = await new GenericContainer(pinned('postgres:16-alpine'))
    .withEnvironment({ POSTGRES_USER: 'gw', POSTGRES_PASSWORD: 'gw', POSTGRES_DB: 'gw' })
    .withCommand(['postgres', '-c', 'max_connections=400', '-c', 'fsync=off'])
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  started.push(pg);
  const redis = await new GenericContainer(pinned('redis:7-alpine')).withExposedPorts(6379).withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/)).start();
  started.push(redis);
  const s3 = await new GenericContainer(pinned('chrislusf/seaweedfs:latest'))
    .withCopyFilesToContainer([{ source: root + 'docker/seaweedfs-s3.json', target: '/etc/seaweedfs/s3.json' }])
    .withCommand(['server', '-dir=/data', '-s3', '-s3.port=8333', '-s3.config=/etc/seaweedfs/s3.json'])
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  started.push(s3);

  const s3Url = `http://${s3.getHost()}:${s3.getMappedPort(8333)}`;
  await ensureBucket(s3Url, 'media');
  const env = {
    ...process.env,
    TEST_DATABASE_URL: `postgres://gw:gw@${pg.getHost()}:${pg.getMappedPort(5432)}/gw`,
    TEST_REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
    TEST_S3_ENDPOINT: s3Url,
    TEST_S3_BUCKET: 'media',
    TEST_S3_ACCESS_KEY_ID: 'gwdev',
    TEST_S3_SECRET_ACCESS_KEY: 'gwdev-s3-secret',
    TURBO_TELEMETRY_DISABLED: '1',
  };
  console.log(`integration services: postgres, redis, s3 (${s3Url})`);
  const code = await new Promise((resolve) => {
    const p = spawn('pnpm', ['exec', 'turbo', 'run', 'test', '--force', '--concurrency=2', ...process.argv.slice(2)], { stdio: 'inherit', env, cwd: root, shell: process.platform === 'win32' });
    p.on('exit', (c) => resolve(c ?? 1));
  });
  return code;
}

async function ensureBucket(endpoint, bucket) {
  const { S3Client, CreateBucketCommand, PutObjectCommand, DeleteObjectCommand } = await import('@aws-sdk/client-s3');
  const c = new S3Client({ endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: 'gwdev', secretAccessKey: 'gwdev-s3-secret' } });
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    try {
      await c.send(new CreateBucketCommand({ Bucket: bucket }));
      ready = true;
    } catch (e) {
      if (e?.name === 'BucketAlreadyOwnedByYou' || e?.name === 'BucketAlreadyExists') ready = true;
      else await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!ready) throw new Error('S3 server did not come up');
  // warm-up: the first write makes SeaweedFS allocate a volume (seconds); do it before any test has a short timeout
  for (let i = 0; i < 30; i++) {
    try {
      await c.send(new PutObjectCommand({ Bucket: bucket, Key: 'warmup', Body: 'ok' }));
      await c.send(new DeleteObjectCommand({ Bucket: bucket, Key: 'warmup' }));
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error('S3 server accepts no writes');
}

let code = 1;
try {
  code = await main();
} catch (e) {
  console.error(e);
} finally {
  for (const c of started.reverse()) await c.stop().catch(() => {});
}
process.exit(code);
