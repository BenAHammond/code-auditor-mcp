#!/usr/bin/env node
/**
 * Stamp the package version into the compiled build before `tsc` runs.
 *
 * The version lives in exactly one place — package.json. This writes it to
 * `src/version.generated.ts`, which `tsc` then compiles into `dist/` as a
 * literal. The CLI (`--version`) and the MCP server both read that literal, so
 * a stale binary reports the version it was *built as* — not whatever
 * package.json happens to be on disk at runtime.
 *
 * This is the fix for "a stale build announced itself as the source tree's
 * version and produced findings that looked like eight rules reverting at once."
 *
 * Runs at the START of the build chain (`build:version && tsc && …`) because
 * the file must exist before `tsc` compiles it. The generated file is committed
 * so `tsx src/cli.ts` (dev, no build) still works; it is regenerated on every
 * build, and `src/version.spec.ts` fails if it ever drifts from package.json.
 *
 * `renderVersionFile()` is exported so `verify-version-fresh.mjs` can diff the
 * committed file against the generator's output in-process.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The generated file's repo-relative path. */
export const VERSION_FILE = 'src/version.generated.ts';

/**
 * Render `src/version.generated.ts` from the package.json under `root`.
 * @param {string} [root] - The app root (default: this script's parent).
 * @returns {{ version: string, body: string }}
 */
export function renderVersionFile(root = path.join(__dirname, '..')) {
  // package.json is the single source of truth for the version.
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf-8'));
  const version = String(pkg.version || '0.0.0');

  // A bare semver literal is what we want — reject anything surprising so a bad
  // package.json can't silently ship a garbage version string.
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`write-version: refusing to stamp invalid version "${version}"`);
  }

  const body =
    '// @generated — do not edit. Written by `scripts/write-version.mjs`.\n' +
    '//\n' +
    '// The build stamps the package.json version here so a compiled binary reports\n' +
    '// the version it was built as, not whatever package.json is on disk at runtime.\n' +
    '// Regenerate with `npm run build:version` (or any full build).\n' +
    '/** The package version this build was stamped with. */\n' +
    `export const VERSION = '${version}';\n`;
  return { version, body };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The default is the repo root (the build-time `npm run build:version` path).
  // `--out-dir <dir>` redirects the generated file into a temp tree.
  let outRoot = path.join(__dirname, '..');
  const outDirIdx = process.argv.indexOf('--out-dir');
  if (outDirIdx !== -1) {
    const dir = process.argv[outDirIdx + 1];
    if (!dir) {
      console.error('write-version: --out-dir requires a directory argument');
      process.exit(1);
    }
    outRoot = path.resolve(dir);
  }
  let rendered;
  try {
    rendered = renderVersionFile();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const out = path.join(outRoot, VERSION_FILE);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, rendered.body);
  process.stdout.write(`build:version → stamped VERSION=${rendered.version}\n`);
}
