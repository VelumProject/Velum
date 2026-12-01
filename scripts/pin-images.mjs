#!/usr/bin/env node
// Pins every container image we use to an immutable digest.
//   node scripts/pin-images.mjs          resolve tags in docker/images.json -> docker/images.lock.json,
//                                        and rewrite Dockerfile / docker-compose.yml to `tag@sha256:...`
//   node scripts/pin-images.mjs --check  fail if any FROM / image: line is not pinned to the locked digest
// Talks to the registries' public v2 API (anonymous pull tokens); needs no Docker daemon.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');
const FILES = ['Dockerfile', 'docker-compose.yml'];
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

function parse(ref) {
  // [registry/]repo:tag
  const [name, tag = 'latest'] = ref.split('@')[0].split(/:(?=[^/]+$)/);
  const parts = name.split('/');
  const hasRegistry = parts.length > 1 && /[.:]/.test(parts[0]);
  const registry = hasRegistry ? parts[0] : 'docker.io';
  let repo = hasRegistry ? parts.slice(1).join('/') : name;
  if (registry === 'docker.io' && !repo.includes('/')) repo = `library/${repo}`;
  return { registry, repo, tag };
}

/** Follows the registry's own `WWW-Authenticate: Bearer realm=…,service=…,scope=…` challenge (anonymous pull). */
async function token(challenge, repo) {
  const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  if (!params.realm) throw new Error(`unsupported auth challenge: ${challenge}`);
  const u = new URL(params.realm);
  if (params.service) u.searchParams.set('service', params.service);
  u.searchParams.set('scope', params.scope ?? `repository:${repo}:pull`);
  const r = await fetch(u);
  if (!r.ok) throw new Error(`token for ${repo}: HTTP ${r.status}`);
  const j = await r.json();
  return j.token ?? j.access_token;
}

async function digestOf(ref) {
  const { registry, repo, tag } = parse(ref);
  const host = registry === 'docker.io' ? 'registry-1.docker.io' : registry;
  const url = `https://${host}/v2/${repo}/manifests/${tag}`;
  let r = await fetch(url, { method: 'HEAD', headers: { accept: ACCEPT } });
  const challenge = r.headers.get('www-authenticate');
  if (r.status === 401 && challenge) r = await fetch(url, { method: 'HEAD', headers: { accept: ACCEPT, authorization: `Bearer ${await token(challenge, repo)}` } });
  const d = r.headers.get('docker-content-digest');
  if (!r.ok || !d?.startsWith('sha256:')) throw new Error(`manifest for ${ref}: HTTP ${r.status}`);
  return d; // the multi-arch index digest when the tag is a manifest list
}

const IMAGE_LINE = /^(\s*(?:# syntax=|FROM|ARG NODE_IMAGE=|image:)\s*"?)([\w./-]+:[\w.-]+)(@sha256:[0-9a-f]{64})?("?.*)$/gm;

const images = JSON.parse(read('docker/images.json'));
if (process.argv.includes('--check')) {
  const lock = JSON.parse(read('docker/images.lock.json'));
  const bad = [];
  for (const f of FILES) {
    for (const m of read(f).matchAll(IMAGE_LINE)) {
      const [, , ref, pin] = m;
      if (!pin || lock[ref] !== pin.slice(1)) bad.push(`${f}: ${ref}${pin ?? ''} (locked: ${lock[ref] ?? 'none'})`);
    }
  }
  if (bad.length) {
    console.error(`unpinned or stale image references:\n  ${bad.join('\n  ')}\nrun: node scripts/pin-images.mjs`);
    process.exit(1);
  }
  console.log(`pin-images: ok (${Object.keys(lock).length} images pinned)`);
} else {
  const lock = {};
  for (const ref of images) lock[ref] = await digestOf(ref);
  writeFileSync(root + 'docker/images.lock.json', JSON.stringify(lock, null, 2) + '\n');
  for (const f of FILES) {
    const src = read(f);
    const out = src.replace(IMAGE_LINE, (all, pre, ref, _pin, post) => (lock[ref] ? `${pre}${ref}@${lock[ref]}${post}` : all));
    if (out !== src) writeFileSync(root + f, out);
  }
  for (const [ref, d] of Object.entries(lock)) console.log(`${ref} -> ${d}`);
}
