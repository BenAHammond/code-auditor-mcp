#!/usr/bin/env node
/**
 * verify-dist-fresh — assert the compiled CLI reflects the current source, by
 * content not mtime.
 *
 * The CLI integration tests (`src/cli-integration.spec.ts`, `src/__tests__/baseline.test.ts`,
 * `verify:gate-budget`, `verify:dist`) execute `dist/cli.js`, not `src/`. If that
 * compiled artifact does not correspond to the TypeScript it was built from, the
 * tests validate a stale CLI — a "green because nothing checked" result that can
 * ship regressions exactly like the Spec 45 warning-blocking change that a stale
 * dist masked.
 *
 * The previous shape of this gate compared `dist/cli.js`'s *mtime* against the
 * mtimes of its `tsc` inputs. An mtime is not a property of the artifact — it is
 * a property of how the filesystem happened to be touched, so a checkout, a
 * `cp -p`, or a `touch` could present a stale dist as fresh (or a fresh dist as
 * stale). This gate now compares *content*: it rebuilds into a temp dir and
 * byte-hashes `dist/cli.js` against the fresh `cli.js`. A real content difference
 * fails; a matching build passes regardless of how old the files are.
 *
 * It does not rebuild in place (rebuilding in place can mask a build failure);
 * it forces a loud `npm run build` first. The temp rebuild is a scratch copy, so
 * it never rewrites the committed `dist/`.
 *
 * Usage (from app/):
 *   node scripts/verify-dist-fresh.mjs
 *
 * Exit code: 0 iff `dist/cli.js` exists and byte-matches a fresh compile of the
 * current source; 1 otherwise (stale content or a failed rebuild).
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Compile the current source into a scratch dir with the project's `tsc` and
 * return the fresh `cli.js` bytes.
 *
 * The flags MUST mirror `npm run build`'s plain `tsc` (which reads the project
 * tsconfig: sourceMap/declaration/declarationMap are all on) — overriding them
 * off here would strip the `//# sourceMappingURL=cli.js.map` trailer the real
 * build emits, so a *matching* build would still hash differently. The only
 * override is `--outDir`, which relocates output without changing any bytes.
 *
 * @param {string} root - The app root.
 * @returns {{ ok: true, bytes: Buffer } | { ok: false, message: string }}
 */
export function compileFreshCli(root) {
  const tsc = resolve(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  const tmp = mkdtempSync(join(tmpdir(), 'ca-dist-fresh-'));
  try {
    const build = spawnSync(tsc, ['--outDir', tmp], { encoding: 'utf-8', cwd: root });
    if (build.status !== 0) {
      return {
        ok: false,
        message:
          `the current source does not compile (tsc exited ${build.status}) — ` +
          `the committed dist cannot be trusted. Run \`npm run build\` and re-run verify:close.\n` +
          `${(build.stderr || build.stdout || '').trim()}`,
      };
    }
    const freshPath = join(tmp, 'cli.js');
    if (!existsSync(freshPath)) {
      return { ok: false, message: 'the scratch compile produced no cli.js — the build layout changed unexpectedly.' };
    }
    return { ok: true, bytes: readFileSync(freshPath) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Compare `<root>/dist/cli.js` with a fresh compile.
 * @param {{ root: string, compile?: (root: string) => ReturnType<typeof compileFreshCli> }} opts
 *   `compile` defaults to the real `tsc` scratch build.
 * @returns {{ ok: boolean, message: string }}
 */
export function verifyDistFresh({ root, compile = compileFreshCli }) {
  const fail = (msg) => ({ ok: false, message: `verify:dist-fresh: ${msg}` });
  const distCli = join(root, 'dist', 'cli.js');
  if (!existsSync(distCli)) return fail('dist/cli.js not found — run `npm run build` first.');
  const committed = readFileSync(distCli);
  const fresh = compile(root);
  if (!fresh.ok) return fail(fresh.message);
  const committedHash = sha256(committed);
  const freshHash = sha256(fresh.bytes);
  if (committedHash !== freshHash) {
    return fail(
      `dist/cli.js does not match a fresh compile of the current source ` +
        `(dist ${committedHash.slice(0, 12)}… vs fresh ${freshHash.slice(0, 12)}…). ` +
        `The compiled CLI is stale and would validate code that is not what shipped. ` +
        `Run \`npm run build\` and re-run verify:close.`,
    );
  }
  return { ok: true, message: `verify:dist-fresh: dist/cli.js matches a fresh compile (sha256 ${freshHash.slice(0, 12)}…).` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ok, message } = verifyDistFresh({ root: process.cwd() });
  if (!ok) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
}
