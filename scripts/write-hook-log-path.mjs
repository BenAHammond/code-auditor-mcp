#!/usr/bin/env node
/**
 * Stamp the hook-log path constants into BOTH the TS reader and the hook writer
 * from one source, so the read half and the write half of the hook's diagnostic
 * log can never drift apart.
 *
 * The hook-log channel spans two languages: `src/hookLog.ts` reads the log the
 * plugin hooks write via `plugin/scripts/hook.mjs`. The directory tail
 * (`code-auditor/logs`) and the file name (`hook.log`) used to be hardcoded in
 * both — one literal in the reader, another in the writer — so a path change in
 * one language silently left the other pointing at nothing. That drift is
 * invisible to a fail-open reader: an absent log reads as "no notice", so every
 * test stayed green while the channel was dead.
 *
 * This writes the two constants to:
 *   - `src/hookLogPath.generated.ts` (imported by `src/hookLog.ts`), and
 *   - `plugin/scripts/hook-log-path.mjs` (imported by `plugin/scripts/hook.mjs`),
 * mirroring the `version.generated.ts` pattern: the value is embedded at build
 * time, so neither language can drift from the other at runtime. The two files
 * are committed (like `version.generated.ts`) so dev runs without a build still
 * work, and regenerated on every build.
 *
 * The end-to-end test in `src/hookLog.spec.ts` runs the real `hook.mjs` writer
 * and asserts the reader resolves the exact file it created.
 *
 * `renderHookLogPathFiles()` is exported so `verify-hook-log-path.mjs` can diff
 * the committed files against the generator's output in-process.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Single source of truth for the hook-log path. The directory tail is the
// historical `${XDG_CACHE_HOME:-$HOME/.cache}/code-auditor/logs` tail; the file
// is the historical `hook.log`.
const HOOK_LOG_DIR_TAIL = 'code-auditor/logs';
const HOOK_LOG_FILE = 'hook.log';

/**
 * The generated files, keyed by repo-relative path.
 * @returns {Record<string, string>} path → file body
 */
export function renderHookLogPathFiles() {
  // Reject anything surprising so a bad edit can't silently ship a path that
  // diverges from the convention the hooks have always written.
  if (!/^[a-z0-9-]+(\/[a-z0-9-]+)+$/.test(HOOK_LOG_DIR_TAIL)) {
    throw new Error(`write-hook-log-path: refusing to stamp invalid tail "${HOOK_LOG_DIR_TAIL}"`);
  }
  if (!/^[a-z0-9.-]+$/.test(HOOK_LOG_FILE)) {
    throw new Error(`write-hook-log-path: refusing to stamp invalid file "${HOOK_LOG_FILE}"`);
  }
  const tsBody =
    '// @generated — do not edit. Written by `scripts/write-hook-log-path.mjs`.\n' +
    '//\n' +
    '// Single source of truth for the hook-log path, shared by the TS reader\n' +
    '// (src/hookLog.ts) and the hook writer (plugin/scripts/hook.mjs via\n' +
    '// plugin/scripts/hook-log-path.mjs). Regenerate with `npm run build:hooklog`.\n' +
    '/** The hook log\'s directory, relative to the XDG cache home. */\n' +
    `export const HOOK_LOG_DIR_TAIL = '${HOOK_LOG_DIR_TAIL}' as const;\n` +
    '/** The hook log\'s file name inside that directory. */\n' +
    `export const HOOK_LOG_FILE = '${HOOK_LOG_FILE}' as const;\n`;
  const mjsBody =
    '// @generated — do not edit. Written by `scripts/write-hook-log-path.mjs`.\n' +
    '//\n' +
    '// Single source of truth for the hook-log path, shared by the TS reader\n' +
    '// (src/hookLog.ts) and the hook writer (plugin/scripts/hook.mjs).\n' +
    '// Regenerate with `npm run build:hooklog`.\n' +
    `export const HOOK_LOG_DIR_TAIL = '${HOOK_LOG_DIR_TAIL}';\n` +
    `export const HOOK_LOG_FILE = '${HOOK_LOG_FILE}';\n`;
  return {
    'src/hookLogPath.generated.ts': tsBody,
    'plugin/scripts/hook-log-path.mjs': mjsBody,
  };
}

/**
 * Write the generated files under `outRoot`.
 * @param {string} outRoot - The repo root (or a temp tree).
 */
export function writeHookLogPathFiles(outRoot) {
  for (const [rel, body] of Object.entries(renderHookLogPathFiles())) {
    const out = path.join(outRoot, rel);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, body);
  }
  process.stdout.write(`build:hooklog → tail=${HOOK_LOG_DIR_TAIL} file=${HOOK_LOG_FILE}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The default is the repo root (the build-time `npm run build:hooklog` path).
  // `--out-dir <dir>` redirects both generated files into a temp tree.
  let outRoot = path.join(__dirname, '..');
  const outDirIdx = process.argv.indexOf('--out-dir');
  if (outDirIdx !== -1) {
    const dir = process.argv[outDirIdx + 1];
    if (!dir) {
      console.error('write-hook-log-path: --out-dir requires a directory argument');
      process.exit(1);
    }
    outRoot = path.resolve(dir);
  }
  try {
    writeHookLogPathFiles(outRoot);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
