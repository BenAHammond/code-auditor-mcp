#!/usr/bin/env node
/**
 * `src/languages/go/database-api.json` is hand-curated: which of a database
 * package's methods run a statement is a judgement, but every name it lists
 * must exist. Each package's own declarations are the authority, so this gate
 * checks every listed type, function and method against `go doc -all <pkg>`.
 *
 * A package `go doc` cannot read (no Go toolchain, or a module absent from the
 * module cache) is reported SKIPPED by name, never assumed correct. The gate
 * fails when a listed name is not declared, or when even `database/sql` cannot
 * be read on a machine that has a Go toolchain.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const tablePath = fileURLToPath(new URL('../src/languages/go/database-api.json', import.meta.url));
const api = JSON.parse(readFileSync(tablePath, 'utf8'));

/** `go doc -all` output for a package, or why it could not be read. */
function goDoc(pkg) {
  try {
    return { doc: execFileSync('go', ['doc', '-all', pkg], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (err) {
    const why = String(err.stderr || err.message || err).trim().split('\n')[0];
    return { doc: null, why };
  }
}

/** Whether a Go toolchain is on PATH. */
function hasGo() {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

let failed = false;
for (const [pkg, surface] of Object.entries(api)) {
  const { doc, why } = goDoc(pkg);
  if (doc === null) {
    console.log(`SKIPPED ${pkg}: go doc cannot read it here (${why})`);
    continue;
  }
  const types = new Set([...doc.matchAll(/^type (\w+)\b/gm)].map((m) => m[1]));
  const funcs = new Set([...doc.matchAll(/^func (?:\([^)]*\) )?(\w+)\(/gm)].map((m) => m[1]));
  const missingTypes = surface.handleTypes.filter((t) => !types.has(t));
  const missingFuncs = [...surface.handleFunctions, ...surface.handleMethods, ...surface.statementMethods].filter((m) => !funcs.has(m));
  if (missingTypes.length || missingFuncs.length) {
    failed = true;
    console.log(`FAIL ${pkg}: not declared: ${[...missingTypes, ...missingFuncs].join(', ')}`);
  } else {
    console.log(`ok   ${pkg}`);
  }
}
if (hasGo() && goDoc('database/sql').doc === null) {
  failed = true;
  console.log('FAIL database/sql: a Go toolchain is installed but go doc cannot read the standard library');
}
process.exit(failed ? 1 : 0);
