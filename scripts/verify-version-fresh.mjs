#!/usr/bin/env node
/**
 * verify-version-fresh — assert the committed version stamp still matches its
 * single source.
 *
 * The version lives in exactly one place — package.json. `scripts/write-version.mjs`
 * stamps it into `src/version.generated.ts`, which `tsc` then compiles into the
 * CLI's `--version` literal. `src/version.spec.ts` checks the *value* at test
 * time (a version bump without a rebuild), but nothing checks the generated
 * file's *freshness* against the generator — a hand-edited `version.generated.ts`
 * (or a stale one after a partial build) silently ships a version string that no
 * longer matches package.json, which is the stale-binary defect in a new costume.
 *
 * This gate renders `src/version.generated.ts` in memory (the generator's
 * exported `renderVersionFile()`) and fails when the committed file differs from
 * that output — the same shape
 * as `verify-hook-log-path.mjs`: it never rewrites the committed file (that would
 * mask a bad edit), it fails with exit 1 and names the stale file, and the fix
 * is a loud `npm run build:version`.
 *
 * Usage (from app/):
 *   node scripts/verify-version-fresh.mjs
 *
 * Exit code: 0 iff the committed `src/version.generated.ts` byte-matches the
 * generator's current output; 1 otherwise (stale file named).
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderVersionFile, VERSION_FILE } from './write-version.mjs';

// The shipped JSON manifests also carry the version (as published data the
// plugin's resolution path and the MCP install read). They are stamped by
// scripts/write-manifest-version.mjs at build time; a hand-bump of package.json
// without a rebuild leaves them stale — the exact Directive I defect. Assert
// each one still equals package.json, naming the file on mismatch.
const MANIFEST_CHECKS = [
  {
    file: 'plugin/.claude-plugin/plugin.json',
    label: 'plugin/.claude-plugin/plugin.json (plugin version)',
    get: (o) => o.version,
  },
  {
    file: 'server.json',
    label: 'server.json version',
    get: (o) => o.version,
  },
  {
    file: 'server.json',
    label: 'server.json packages[0].version',
    get: (o) => o.packages?.[0]?.version,
  },
  {
    file: '.claude-plugin/marketplace.json',
    label: '.claude-plugin/marketplace.json plugins[0].version',
    get: (o) => o.plugins?.[0]?.version,
  },
];

/**
 * Check the committed version stamp and the shipped manifests under `root`.
 * @param {string} root - The app root.
 * @returns {{ ok: boolean, messages: string[] }} `messages` are stdout lines when
 *   ok, otherwise the single failure line (stderr).
 */
export function verifyVersionFresh(root) {
  const fail = (msg) => ({ ok: false, messages: [`verify:version-fresh: ${msg}`] });
  let rendered;
  try {
    rendered = renderVersionFile(root);
  } catch (e) {
    return fail(`generator failed: ${e.message}`);
  }
  let committed = null;
  try {
    committed = readFileSync(join(root, VERSION_FILE), 'utf8');
  } catch {
    /* missing counts as stale */
  }
  if (committed !== rendered.body) {
    return fail(
      `stale generated file — ${VERSION_FILE} differs from the single source ` +
        `(scripts/write-version.mjs). Run \`npm run build:version\` and re-run verify:close.`,
    );
  }
  const messages = [`verify:version-fresh: ${VERSION_FILE} matches the single source.`];

  const pkgVersion = rendered.version;
  for (const check of MANIFEST_CHECKS) {
    let declared;
    try {
      declared = check.get(JSON.parse(readFileSync(join(root, check.file), 'utf-8')));
    } catch (err) {
      return fail(`cannot read ${check.file}: ${err.message}`);
    }
    if (declared !== pkgVersion) {
      return fail(
        `version mismatch — ${check.label} declares ${declared ?? '(missing)'} but ` +
          `package.json declares ${pkgVersion}. Run \`npm run build\` to re-stamp the shipped manifests.`,
      );
    }
  }
  messages.push(
    `verify:version-fresh: shipped manifests (plugin.json, server.json, marketplace.json) match package.json ${pkgVersion}.`,
  );
  return { ok: true, messages };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ok, messages } = verifyVersionFresh(process.cwd());
  if (!ok) {
    console.error(messages.join('\n'));
    process.exit(1);
  }
  for (const m of messages) console.log(m);
}
