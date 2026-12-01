#!/usr/bin/env node
// Architectural lint (no deps): enforces the non-negotiable rules that a type checker can't.
//  1. Only packages/ledger may write ledger tables (journal_*, balances_cache, holds).
//  2. No floating-point money: parseFloat/toFixed/Number() on money-ish identifiers outside tests.
//  3. No console.log of request bodies / prompts in services.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|mts)$/.test(name)) files.push(p);
  }
})(join(root, 'packages'));
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|mts)$/.test(name)) files.push(p);
  }
})(join(root, 'apps'));

const violations = [];
const LEDGER_TABLES = /\b(?:insert|update|delete)\(\s*(journalTx|journalEntries|balancesCache|holds)\b/;
const RAW_LEDGER_SQL = /\b(?:insert\s+into|update|delete\s+from)\s+"?(journal_tx|journal_entries|balances_cache|holds)\b/i;
const FLOAT_MONEY = /(parseFloat|\.toFixed\(|Number\()\s*[^)]*\b(amount|balance|cost|price|usd|micro|held|charged)\w*/i;

for (const f of files) {
  const rel = relative(root, f).split(sep).join('/');
  const isTest = /\/test\//.test(rel);
  const inLedger = rel.startsWith('packages/ledger/');
  const inDbSchema = rel.startsWith('packages/db/');
  const src = readFileSync(f, 'utf8');
  src.split('\n').forEach((line, i) => {
    const at = `${rel}:${i + 1}`;
    if (!inLedger && !inDbSchema && !isTest && (LEDGER_TABLES.test(line) || RAW_LEDGER_SQL.test(line))) {
      violations.push(`${at}  ledger tables may only be written by packages/ledger`);
    }
    if (!isTest && FLOAT_MONEY.test(line) && !/lint-allow-number/.test(line)) {
      violations.push(`${at}  possible float money conversion (use bigint micro-USD; add "lint-allow-number" if intentional)`);
    }
    if (!isTest && /console\.log\([^)]*\b(body|prompt|messages|req)\b/.test(line)) {
      violations.push(`${at}  never log request bodies/prompts`);
    }
  });
}

if (violations.length) {
  console.error(`check-boundaries: ${violations.length} violation(s)\n` + violations.map((v) => `  - ${v}`).join('\n'));
  process.exit(1);
}
console.log(`check-boundaries: ok (${files.length} files)`);
