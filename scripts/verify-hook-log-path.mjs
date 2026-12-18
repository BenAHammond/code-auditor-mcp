#!/usr/bin/env node
/**
 * verify-hook-log-path — assert the committed hook-log path files still match
 * their single source.
 *
 * The hook-log channel spans two languages: `src/hookLog.ts` reads the log that
 * `plugin/scripts/hook.mjs` (via `plugin/scripts/hook-log-path.mjs`) writes.
 * The directory tail and file name are single-sourced in
 * `scripts/write-hook-log-path.mjs`, which stamps them into both
 * `src/hookLogPath.generated.ts` and `plugin/scripts/hook-log-path.mjs`. A
 * generated artifact with no freshness check is the stale-`dist` failure in a new
 * costume: a hand-edited `hook-log-path.mjs` (or a stale `.generated.ts`) silently
 * re-introduces the two-language drift this generator exists to kill, and the
 * fail-open reader turns that drift into "no notice" rather than an error, so the
 * suite stays green while the channel is dead.
 *
 * This gate renders both files in memory (the generator's exported
 * `renderHookLogPathFiles()`) and fails when either committed file differs from
 * that output — the same shape as
 * `verify-dist-fresh.mjs`: it never rewrites the committed files (that would mask
 * a bad edit), it fails with exit 1 and names the stale file, and the fix is a
 * loud `npm run build:hooklog`.
 *
 * Usage (from app/):
 *   node scripts/verify-hook-log-path.mjs
 *
 * Exit code: 0 iff both committed files byte-match the generator's current
 * output; 1 otherwise (stale file named).
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHookLogPathFiles } from './write-hook-log-path.mjs';

/**
 * Compare the committed generated files under `root` with the generator's output.
 * @param {string} root - The app root.
 * @returns {{ ok: boolean, message: string }}
 */
export function verifyHookLogPath(root) {
  let rendered;
  try {
    rendered = renderHookLogPathFiles();
  } catch (e) {
    return { ok: false, message: `verify:hook-log-path: generator failed: ${e.message}` };
  }
  const rels = Object.keys(rendered);
  const stale = [];
  for (const rel of rels) {
    let committed;
    try {
      committed = readFileSync(join(root, rel), 'utf8');
    } catch {
      committed = null;
    }
    if (committed !== rendered[rel]) stale.push(rel);
  }
  if (stale.length > 0) {
    return {
      ok: false,
      message:
        `verify:hook-log-path: stale generated file(s) — ${stale.join(', ')} differ(s) from the ` +
        `single source (scripts/write-hook-log-path.mjs). Run \`npm run build:hooklog\` ` +
        `and re-run verify:close.`,
    };
  }
  return {
    ok: true,
    message: `verify:hook-log-path: ${rels.length} generated file(s) match the single source.`,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ok, message } = verifyHookLogPath(process.cwd());
  if (!ok) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
}
