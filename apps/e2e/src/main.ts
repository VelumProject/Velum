// pnpm e2e  (needs `pnpm contracts:build` and Anvil on PATH or ANVIL_BIN)
import { runE2E } from './run.ts';

const t0 = Date.now();
try {
  const r = await runE2E((s) => process.stdout.write(`${s}\n`));
  process.stdout.write(`\nE2E passed: ${r.steps.length} steps in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
} catch (e) {
  process.stderr.write(`\nE2E FAILED: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
