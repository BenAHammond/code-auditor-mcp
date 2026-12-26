/**
 * verify:languages — the multilingual-wiring guard.
 *
 * The Go handler was once built and validated against real cloned repos, then
 * dropped without an announcement across a series of individually-reasonable
 * CLI refactors: `functionScanner.ts`'s `getLanguageFromPath` no longer mapped
 * `.go`, the native `analyzer-src/` subprocess was orphaned (zero TS references,
 * since removed in Spec 68 §11),
 * and `CrossLanguageSOLIDAnalyzer` was deleted in Spec 33 "because it appeared
 * in no run" — which now reads as removing something already orphaned, not
 * something dead. Not unbuilt: abandoned silently.
 *
 * That is the file-accounting failure one level up. A file silently dropped is
 * a hard error; a *language* silently dropped is not. `.go` files were
 * discovered, parsed, and handed to nobody — and nothing said so.
 *
 * This script is the language-level analogue of that accounting. It has two
 * phases, because the wiring has two call paths that used to diverge:
 *
 *   Phase A — the AUDIT path. A fixture with one `.go` and one `.ts` file must
 *   route them to *different* rule sets: the `.ts` file to the TypeScript
 *   pipeline (`documentation::function-documentation`), the `.go` file to the
 *   Go phase rules (`analyzer` in solid/go). Catches the Go file
 *   being silently fed to the TypeScript-tuned analyzers (the 762-finding gin
 *   result) instead of the Go subprocess.
 *
 *   Phase B — the INDEX path. The same fixture is run through `index sync`,
 *   which uses a *different* `getLanguageFromPath` (the one that used to return
 *   `unknown` for `.go`, silently indexing Go functions with a bogus language
 *   and empty relational data). It must index the `.go` function with
 *   `language = 'go'` and the `.ts` control with `language = 'typescript'`.
 *   Catches a language dropped from the index/scan wiring specifically.
 *
 * If any future refactor unwires Go on either path, the corresponding assertion
 * fails — the loss becomes unshippable instead of discoverable months later.
 *
 * Usage (from app/):
 *   npm run build && npm run verify:languages
 *
 * Exit code: 0 iff both phases pass; 1 otherwise, with the failure named per
 * the specific wiring loss.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CLI = resolve(process.cwd(), 'dist/cli.js');
if (!existsSync(CLI)) {
  console.error('verify:languages: dist/cli.js not found — run `npm run build` first.');
  process.exit(1);
}

// The two files now deliberately carry *different* findings, because the two
// paths are supposed to differ:
//
//   - index.ts  → the TypeScript pipeline. An exported function with no doc
//     comment triggers `documentation::function-documentation`.
//
//   - main.go   → the Go phase rules. A dot import (`import . "fmt"`) triggers
//     the Go `go` analyzer (`analyzer: "go"`, category
//     `import-style`), a finding only the Go phase rules can emit. The same file
//     still declares an exported `ProcessOrder` so Phase B has a function to
//     index.
//
// The old fixture had both files carry the *same* `documentation` violation and
// asserted they shared an `analyzer::rule` — that asserted the very defect this
// restore removes (Go fed to the TypeScript-tuned documentation analyzer). The
// correct invariant is divergence: Go is judged by Go's conventions. Since the
// language-parity work the documentation rules read Go too, by go/doc's rules
// (an exported name needs an adjacent comment; no @param/@returns), so the
// guard below checks *how* Go is judged, not that it is never documented.
const GO_SOURCE = `package sample

import . "fmt"

func ProcessOrder(orderID string) error {
	if orderID == "" {
		return nil
	}
	return nil
}

// ShipOrder ships the order with the given id.
func ShipOrder(orderID string) error {
	_ = orderID
	return nil
}
`;

const TS_SOURCE = `export function ProcessOrder(orderID: string): Error | null {
	if (orderID === "") {
		return new Error("empty order id");
	}
	return null;
}
`;

// A `*_test.go` fixture. Under `go test` this file is compiled only by the test
// binary, never as production API. It is excluded by the default `excludePaths`
// glob `**/*_test.go` (src/config/defaults.ts) — configuration, not a rule-level
// predicate. It carries the same dot import that flags `main.go`, plus a `Test*`
// function — so if the default glob regresses, this file produces findings and
// the guard below fails.
const GO_TEST_SOURCE = `package sample

import . "fmt"

func TestProcessOrder(t *testing.T) {
	if ProcessOrder("") != nil {
		Println("bad")
	}
}
`;

// A Lua file (tree-sitter-lua). The audit-path guard: the file must be *analyzed*
// (file accounting — not skipped as an unknown extension) and may draw findings
// only from rules that read Lua (LUA_RULES), never from the TypeScript-tuned
// analyzers. It returns a module that nothing requires and no .toc lists, so
// `unreferenced-module` (which reads Lua's module graph) reports it. The index-path guard reads its function back under
// the qualified dotted name with language = 'lua'.
const LUA_SOURCE = `local Addon = {}

--- Processes one order.
function Addon.ProcessOrder(orderID)
	if orderID == "" then
		return nil
	end
	return orderID
end

return Addon
`;

// NOTE: the source dir name must not contain `fixture`, `mock`, `test`,
// `spec`, or `__tests__` — `documentation.exemptPatterns` (src/config/defaults.ts)
// matches those as bare substrings against the file path, so a `fixture/` dir
// would silently exempt both files and the guard would assert against nothing.
const outDir = mkdtempSync(join(tmpdir(), 'ca-verify-langs-out-'));
const fixtureDir = mkdtempSync(join(tmpdir(), 'ca-verify-langs-src-'));
// Phase A runs the real audit path, which writes its index to the fallback OS
// cache and (with the K10 cache GC wired in) would reap superseded pinned-CLI
// copies and abandoned project indexes there. Point XDG_CACHE_HOME at a throwaway
// dir so the audit never touches the operator's real cache.
const cacheDir = mkdtempSync(join(tmpdir(), 'ca-verify-langs-cache-'));
// Early `process.exit` calls skip the `finally` blocks below; remove every scratch dir on exit.
process.on('exit', () => { for (const d of [outDir, fixtureDir, cacheDir]) rmSync(d, { recursive: true, force: true }); });
writeFileSync(join(fixtureDir, 'main.go'), GO_SOURCE);
writeFileSync(join(fixtureDir, 'sample_test.go'), GO_TEST_SOURCE);
writeFileSync(join(fixtureDir, 'index.ts'), TS_SOURCE);
writeFileSync(join(fixtureDir, 'addon.lua'), LUA_SOURCE);

// ── Phase A: the audit path ─────────────────────────────────────────────────
let report;
try {
  execFileSync('node', ['--expose-gc', CLI, 'audit', '--path', fixtureDir, '-f', 'json', '-o', outDir], {
    stdio: 'pipe',
    env: { ...process.env, XDG_CACHE_HOME: cacheDir },
  });
  report = JSON.parse(readFileSync(join(outDir, 'audit-report.json'), 'utf8'));
} catch (err) {
  // The audit CLI may exit non-zero on violations; that is not a script error
  // here — we only care about the report it writes.
  const reportPath = join(outDir, 'audit-report.json');
  if (!existsSync(reportPath)) {
    console.error('verify:languages: audit produced no report. Exit code:', err.status ?? err);
    rmSync(outDir, { recursive: true, force: true });
    process.exit(1);
  }
  report = JSON.parse(readFileSync(reportPath, 'utf8'));
}

// Collect per-file `{ analyzer, rule }` pairs from the JSON report.
function findingsForFile(file) {
  const findings = [];
  for (const result of Object.values(report.analyzerResults ?? {})) {
    for (const v of result.violations ?? result.findings ?? []) {
      if ((v.file ?? '').endsWith(file)) {
        findings.push({
          analyzer: v.analyzer ?? result.analyzer ?? '?',
          rule: v.rule ?? '',
          message: v.message ?? '',
        });
      }
    }
  }
  return findings;
}

// The analyzer buckets only the Go phase rules emit: at least one `.go` finding
// must come from them, or Go is not reaching its own rules. (Documentation
// findings on Go are expected and checked separately, against go/doc.)
const GO_ANALYZERS = new Set(['solid', 'go']);

const goFindings = findingsForFile('main.go');
const tsFindings = findingsForFile('index.ts');
const goTestFindings = findingsForFile('sample_test.go');
// The rules that read Lua. A finding on the .lua file from any other rule means
// the file was routed to an analyzer tuned for another language.
const LUA_RULES = new Set(['unreferenced-module', 'circular-dependency']);
const luaFindings = findingsForFile('addon.lua');
const foreignLuaFindings = luaFindings.filter((f) => !LUA_RULES.has(f.rule));
// Dropped = listed under an accounting reason as not analyzed. A `partial`
// entry (a language some rules do not cover yet) was analyzed by the rest.
const luaAnalyzed = !Object.values(report.metadata?.fileAccounting?.reasons ?? {})
  .some((r) => (r.files ?? []).some((f) => (f.filePath ?? '').endsWith('addon.lua') && !f.partial));

console.log('');
console.log('verify:languages — mixed-language fixture (.go + .ts + _test.go + .lua)');
/** One audit line: the file's finding count and `analyzer::rule` list. */
function auditLine(label, findings, none = '(none)') {
  const list = findings.map(f => `${f.analyzer}${f.rule ? '::' + f.rule : ''}`).join(', ') || none;
  console.log(`  [audit] ${label} →`, findings.length, 'finding(s):', list);
}
auditLine('main.go       ', goFindings);
auditLine('index.ts      ', tsFindings);
auditLine('sample_test.go', goTestFindings, '(none — exempt)');
console.log('  [audit] addon.lua      →', luaAnalyzed ? 'analyzed,' : 'DROPPED,', luaFindings.length, 'finding(s)');

// ── Phase B: the index path ─────────────────────────────────────────────────
// `index sync` stores function rows through functionScanner.ts, which used to
// carry its own `getLanguageFromPath` returning `unknown` for `.go`. Re-run it
// against a fresh data dir and assert the indexed `language` column.
const dataDir = mkdtempSync(join(tmpdir(), 'ca-verify-langs-data-'));
process.on('exit', () => rmSync(dataDir, { recursive: true, force: true }));
let syncOk = true;
try {
  execFileSync('node', ['--expose-gc', CLI, 'index', 'sync', '--path', fixtureDir, '--json'], {
    env: { ...process.env, CODE_AUDITOR_DATA_DIR: dataDir },
    stdio: 'pipe',
  });
} catch (err) {
  syncOk = false;
  console.error('verify:languages: index sync failed. Exit code:', err.status ?? err);
}

// Replicate dataPaths.ts resolvePersistedIndexPath(projectRoot) for the
// CODE_AUDITOR_DATA_DIR-scoped layout: <dataDir>/projects/<sha256(root)[:16]>/index.db
function indexDbPath(dataDirRoot, projectRoot) {
  // dataPaths.ts projectHash hashes the *realpath*, not the lexical path. On
  // macOS `/var` is a symlink to `/private/var`, so the two hash to different
  // keys — the DB is written under one and this guard would look it up under the
  // other. Mirror the realpath resolution (with the same lexical fallback for a
  // path that doesn't exist yet) so the lookup key matches the write key.
  let real = projectRoot;
  try {
    real = realpathSync(projectRoot);
  } catch {
    real = resolve(projectRoot);
  }
  const hash = createHash('sha256').update(real).digest('hex').substring(0, 16);
  return join(resolve(dataDirRoot), 'projects', hash, 'index.db');
}

function indexRowByFile(dbPath, file) {
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT name, language FROM functions WHERE file_path LIKE ? LIMIT 1").get(`%${file}`);
  } finally {
    db.close();
  }
}

function indexLanguageByFile(dbPath, file) {
  const row = indexRowByFile(dbPath, file);
  return row === null ? null : row ? row.language : undefined;
}

const dbPath = indexDbPath(dataDir, fixtureDir);
const goIndexLang = syncOk ? indexLanguageByFile(dbPath, 'main.go') : null;
const tsIndexLang = syncOk ? indexLanguageByFile(dbPath, 'index.ts') : null;
const luaIndexRow = syncOk ? indexRowByFile(dbPath, 'addon.lua') : null;

const NOT_INDEXED = 'not indexed';
const langLabel = (lang) => lang === null ? NOT_INDEXED : lang === undefined ? 'indexed, no language' : `language=${lang}`;
console.log('  [index] main.go  →', langLabel(goIndexLang));
console.log('  [index] index.ts →', langLabel(tsIndexLang));
console.log('  [index] addon.lua →', luaIndexRow ? `${luaIndexRow.name} language=${luaIndexRow.language}` : NOT_INDEXED);
console.log('');

// Clean up all temp dirs before asserting.
rmSync(outDir, { recursive: true, force: true });
rmSync(dataDir, { recursive: true, force: true });
rmSync(cacheDir, { recursive: true, force: true });

const failures = [];

// Phase A assertions.
if (tsFindings.length === 0) {
  failures.push('the .ts control file produced no audit findings — the audit is not emitting findings at all; fix that first.');
} else if (!tsFindings.some(f => f.analyzer === 'documentation' && f.rule === 'function-documentation')) {
  failures.push('the .ts control file did not produce documentation::function-documentation — the TypeScript pipeline is not running its documentation analyzer.');
}

if (goFindings.length === 0) {
  failures.push('the .go file produced no audit findings — Go has been silently dropped from the rule dispatch (no Go phase-rule output).');
} else if (!goFindings.some(f => GO_ANALYZERS.has(f.analyzer))) {
  failures.push(`the .go file produced findings but none from the Go phase rules (analyzer in ${[...GO_ANALYZERS].join('/')}) — the .go file is being analyzed by the TypeScript-tuned analyzers instead.`);
}

// The routing regression guard: Go documentation is judged by go/doc, not by
// JSDoc. `ShipOrder` carries a go/doc comment (a sentence starting with its
// name, no @param/@returns), so any documentation finding on it — or any
// parameter/return-documentation finding on the file — means Go was judged by
// the TypeScript conventions. `ProcessOrder` has no doc comment and is exported,
// so go/doc's rule reports it.
const goDocFindings = goFindings.filter(f => f.analyzer === 'documentation');
if (goDocFindings.some(f => /ShipOrder/.test(f.message ?? '') || /parameter-documentation|return-documentation/.test(f.rule ?? ''))) {
  failures.push('the .go file was judged by JSDoc conventions (a documentation finding on the go/doc-commented ShipOrder, or a parameter/return-documentation finding) — Go is being routed to the TypeScript-tuned documentation rules.');
}
if (!goDocFindings.some(f => f.rule === 'function-documentation' && /ProcessOrder/.test(f.message ?? ''))) {
  failures.push('the .go file\'s undocumented exported ProcessOrder produced no function-documentation finding — the documentation rules are not reading Go.');
}

// The `_test.go` exemption guard: `*_test.go` files are test code, compiled only
// by `go test`, never production API. The default `excludePaths` glob
// `**/*_test.go` keeps them out (configuration alone decides). A finding here
// means test files are being analyzed again — the exact noise that re-dominates
// any Go corpus run.
if (goTestFindings.length !== 0) {
  failures.push('the .go _test.go file produced findings — Go test files are being analyzed instead of excluded (default excludePaths `**/*_test.go` regression).');
}

// Lua: analyzed (not skipped/dropped), and never fed to the TS-tuned analyzers.
if (!luaAnalyzed) {
  failures.push('the .lua file was dropped by file accounting — Lua has been unwired from discovery or the adapter registry.');
}
if (foreignLuaFindings.length !== 0) {
  failures.push(`the .lua file produced findings from rules that do not read Lua (${foreignLuaFindings.map(f => `${f.analyzer}/${f.rule}`).join(', ')}) — it is being routed to analyzers tuned for another language.`);
}
if (!luaFindings.some((f) => f.rule === 'unreferenced-module')) {
  failures.push('the .lua module that nothing requires drew no unreferenced-module finding — Lua has been dropped from the module graph (file-imports lua producer / unreferenced-module formats).');
}

// Phase B assertions.
if (!syncOk) {
  failures.push('index sync did not complete — the index path is broken before any language check.');
} else {
  if (tsIndexLang === undefined) {
    failures.push('the .ts control function was not indexed — the index path is not indexing anything; fix that first.');
  } else if (tsIndexLang !== 'typescript') {
    failures.push(`the .ts control function was indexed with language=${tsIndexLang}, expected typescript.`);
  }
  if (!luaIndexRow) {
    failures.push('the .lua function was not indexed — Lua has been dropped from the index/scan path (functionScanner Lua branch).');
  } else if (luaIndexRow.language !== 'lua' || luaIndexRow.name !== 'Addon.ProcessOrder') {
    failures.push(`the .lua function was indexed as ${luaIndexRow.name} language=${luaIndexRow.language}, expected Addon.ProcessOrder language=lua.`);
  }
  if (goIndexLang === undefined) {
    failures.push('the .go function was not indexed — Go has been silently dropped from the index/scan path (functionScanner getLanguageFromPath).');
  } else if (goIndexLang !== 'go') {
    failures.push(`the .go function was indexed with language=${goIndexLang}, expected go — the index path is mapping .go to the wrong language.`);
  }
}

if (failures.length > 0) {
  console.log('FAIL —');
  for (const f of failures) console.log('  • ' + f);
  process.exit(1);
}

console.log('PASS — audit: .ts → documentation (TS pipeline), .go → Go phase rules, _test.go → exempt, .lua → analyzed with no foreign findings; index: .go→go, .ts→typescript, .lua→lua (qualified name).');
process.exit(0);
