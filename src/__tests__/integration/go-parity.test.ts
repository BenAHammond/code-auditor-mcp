/**
 * Go parity, end to end: the real CLI audit over test-fixtures/go/parity, at
 * default thresholds. Every rule that declares a Go `reads` arm has a row in
 * EXPECTED naming the Go symbol it must report. A rule that claims to read Go
 * but stays silent on its fixture fails here.
 *
 * The fixture is valid Go (gofmt-clean, `go vet` clean).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { accessSync, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MIGRATED_RULES } from '../../phase/rules/registry.js';

const APP = path.resolve(__dirname, '../../..');

/** True when a Go toolchain (`go` and `gofmt`) is on the PATH. */
function hasGo(): boolean {
  try {
    execFileSync('go', ['version'], { stdio: 'pipe' });
    execFileSync('gofmt', ['-l', FIXTURE], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}
const FIXTURE = path.join(APP, 'test-fixtures/go/parity');

type Violation = { rule: string; file: string; line?: number; message: string };

/** rule id → [fixture file, a substring of the message naming the symbol]. */
const EXPECTED: ReadonlyArray<readonly [rule: string, file: string, names: string]> = [
  ['function-length', 'solid/solid.go', '"LongFunction"'],
  ['solid/method-complexity', 'solid/solid.go', '"Branchy"'],
  ['parameter-count', 'solid/solid.go', '"ManyParams" has 7 parameters'],
  ['interface-size', 'solid/solid.go', '"Everything" has 26 members'],
  ['solid/class-size', 'solid/solid.go', '"Service" has 21 methods'],
  ['struct-size', 'solid/more.go', '"Wide" has 16 untagged fields'],
  ['switch-size', 'solid/more.go', 'Switch statement has many case clauses'],
  ['liskov-substitution', 'solid/more.go', '"MustGet" calls panic()'],
  ['function-size', 'solid/more.go', '"Kitchen" has many parameters'],
  ['solid/single-responsibility', 'solid/more.go', '"SaveAndNotify" mixes'],
  ['function-documentation', 'godoc/docs.go', "exported function 'Undocumented'"],
  ['class-documentation', 'godoc/docs.go', "Type 'Bare'"],
  ['method-documentation', 'godoc/docs.go', "'Bare.Run'"],
  // The "lacks a comment" and "should start with" paths share a rule id: the
  // message names which one fired.
  ['function-documentation', 'godoc/exported.go', "'Lookup' should start with 'Lookup'"],
  // Methods counted across the package's files, not the declaring file.
  ['solid/class-size', 'solid/ledger.go', '"Ledger" has 21 methods across 3 files'],
];

/** Documented, unexported-and-small, or otherwise compliant Go symbols that
 *  no rule may report: the negative half of each row above. */
const NOT_REPORTED: ReadonlyArray<readonly [file: string, symbol: string]> = [
  ['godoc/docs.go', 'Documented'],
  ['godoc/docs.go', 'unexportedTiny'],
  ['godoc/docs.go', 'Described'],
];

/**
 * `// want: rule[, rule]` / `// want-not: rule[, rule]` markers (both may share
 * one comment, separated by `;`) in the fixture
 * (Go's analysistest convention): a finding of each rule must / must not be
 * reported on that line. A marker alone on a comment line targets the next line.
 */
type Marker = { file: string; line: number; rule: string; want: boolean; noCandidate?: boolean };
function readMarkers(root: string, dir = ''): Marker[] {
  const out: Marker[] = [];
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) { out.push(...readMarkers(root, rel)); continue; }
    // .ts too: a cross-language rule (Go struct ↔ TS interface) reports on the
    // TypeScript mirror, and only because it read the Go side.
    if (!entry.name.endsWith('.go') && !entry.name.endsWith('.ts')) continue;
    readFileSync(path.join(root, rel), 'utf-8').split('\n').forEach((text, i) => {
      // `// want: a, b; want-not: c` — clauses separated by `;`.
      const at = text.search(/\/\/\s*(want(-not)?|no-candidate):/);
      if (at < 0) return;
      const line = text.trim().startsWith('//') ? i + 2 : i + 1;
      for (const clause of text.slice(at + 2).split(';')) {
        // `no-candidate: rule` — a want-not on a line that is deliberately
        // not a site of the rule at all (a log line, not SQL).
        const m = /^\s*(want|want-not|no-candidate):\s*(.+)$/.exec(clause);
        if (!m) continue;
        for (const rule of m[2].split(',').map((r) => r.trim()).filter(Boolean)) {
          out.push({ file: rel, line, rule, want: m[1] === 'want', ...(m[1] === 'no-candidate' ? { noCandidate: true } : {}) });
        }
      }
    });
  }
  return out;
}
const MARKERS = readMarkers(FIXTURE);

/**
 * The Go lines a finding can never land on: inside a raw string, or continuing
 * an expression the line before left open. A Go finding is reported on the line
 * where its call or statement starts, so a `want-not` marker on such a line
 * passes whatever the rule does and checks nothing.
 */
function continuationLines(source: string): Set<number> {
  const out = new Set<number>();
  let inRaw = false;
  let previous = '';
  source.split('\n').forEach((text, i) => {
    const code = inRaw ? text : text.replace(/\/\/.*$/, '');
    const opensGroup = /^\s*(var|const|type|import)\s*\($/.test(previous);
    if (inRaw || (!opensGroup && /(\(|,|\+|&&|\|\||=)\s*$/.test(previous))) out.add(i + 1);
    if (((code.match(/`/g) ?? []).length % 2) === 1) inRaw = !inRaw;
    if (!inRaw && code.trim() !== '') previous = code.trimEnd();
  });
  return out;
}

function audit(cwd: string, out: string): number {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd = process.execPath;
  let argv = [dist];
  try {
    accessSync(dist);
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts')];
  }
  try {
    execFileSync(cmd, [...argv, 'audit', '--path', '.', '--format', 'json', '--output', out], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 90_000,
      env: { ...process.env, CODE_AUDITOR_DATA_DIR: path.join(cwd, '.ca-data'), CODE_AUDITOR_TELEMETRY: '0', NO_COLOR: '1' },
    });
    return 0;
  } catch (err: any) {
    return err.status ?? 1;
  }
}

describe('Go parity: every Go-reading rule reports its Go fixture', () => {
  let dir: string;
  let proj: string;
  let violations: Violation[];
  let coverage: Array<{ ruleId: string; state: string; reason?: string }> = [];
  let diagnostics: Array<{ kind?: string; message?: string }> = [];
  /** Every rule candidate the report records with its disposition. */
  let candidates: Array<{ ruleId: string; file: string; line: number; disposition: string }> = [];

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-go-parity-')));
    proj = path.join(dir, 'proj');
    cpSync(FIXTURE, proj, { recursive: true });
    const out = path.join(dir, 'out');
    expect([0, 2]).toContain(audit(proj, out));
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    violations = Object.values(report.analyzerResults as Record<string, { violations?: Violation[] }>)
      .flatMap((r) => r.violations ?? []);
    coverage = (report.metadata?.coverage ?? []) as typeof coverage;
    diagnostics = (report.diagnostics ?? report.metadata?.diagnostics ?? []) as typeof diagnostics;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as { ruleId?: string; file?: string; span?: { line?: number }; disposition?: string };
      if (n.ruleId && n.disposition && n.file && n.span?.line) {
        candidates.push({ ruleId: n.ruleId, file: n.file, line: n.span.line, disposition: n.disposition });
      }
      for (const v of Object.values(node)) walk(v);
    };
    walk(report);
  }, 180_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it.each(NOT_REPORTED)('%s: nothing reports %s', (file, symbol) => {
    const hits = violations.filter((v) => path.relative(proj, v.file) === file && new RegExp(`['"]${symbol}[.'"]`).test(v.message));
    expect(hits.map((v) => `${v.rule}: ${v.message}`)).toEqual([]);
  });

  // The declarations are the contract: a rule whose Go arm is not `reads`
  // must stay silent on Go, and a rule that claims to read Go must have a row
  // above proving it.
  const goArm = (rule: (typeof MIGRATED_RULES)[number]) =>
    (rule.needs as { languages?: { go?: object } }).languages?.go;
  const notReadingGo = MIGRATED_RULES.filter((r) => goArm(r) && !('reads' in goArm(r)!)).map((r) => r.id);
  const readingGo = MIGRATED_RULES.filter((r) => goArm(r) && 'reads' in goArm(r)!).map((r) => r.id);

  it('no rule whose Go arm is inapplicable/coveredBy reports on a Go file', () => {
    const leaks = violations.filter((v) => v.file.endsWith('.go') && notReadingGo.includes(v.rule));
    expect(leaks.map((v) => `${v.rule}: ${v.message}`)).toEqual([]);
  });

  // A rule one audit cannot show — it reads history across runs — is proven by
  // the named spec instead, which must name the rule and exercise a .go file.
  const PROVEN_BY_SPEC: Readonly<Record<string, string>> = {
    'dry/diverging-clone': 'src/__tests__/spec70-dry-pair-seed-persist.spec.ts',
    // Edit-scoped: it judges the lines an edit adds, so this fixture's full audit
    // reports it notApplicable; its Go reading is proven through the rule there.
    'silenced-check': 'src/phase/silencedChecks.spec.ts',
    'type-escape': 'src/phase/typeEscapes.spec.ts',
    'work-marker': 'src/phase/leftovers.spec.ts',
    'debug-print': 'src/phase/leftovers.spec.ts',
    'stub-body': 'src/phase/stubBodies.spec.ts',
    'test-environment-branch': 'src/phase/testEnvironment.spec.ts',
    'unreachable-code': 'src/phase/shortCircuits.spec.ts',
    'constant-condition': 'src/phase/shortCircuits.spec.ts',
    'weakened-test': 'src/phase/weakenedTests.spec.ts',
    'nil-error-return': 'src/phase/goNilErrReturns.spec.ts',
    'undeclared-import': 'src/phase/undeclaredImports.spec.ts',
    'harness-tampering': 'src/phase/harnessTampering.spec.ts',
    'deprecated-call': 'src/phase/deprecatedCalls.spec.ts',
    'fixture-special-case': 'src/phase/fixtureSpecialCases.spec.ts',
    'weakened-config': 'src/phase/weakenedConfig.spec.ts',
    'always-true-check': 'src/phase/stubBodies.spec.ts',
    'flaky-mask': 'src/phase/flakyMasks.spec.ts',
  };

  it.each(Object.entries(PROVEN_BY_SPEC))('%s is proven on Go by %s', (rule, spec) => {
    const text = readFileSync(path.join(APP, spec), 'utf-8');
    expect(text).toContain(`'${rule}'`);
    expect(text).toMatch(/['"][\w/-]+\.go['"]/);
  });

  // A rule whose input this audit cannot supply yet is held to the honest
  // state instead — the coverage panel says `incomplete` and why, never `clean`
  // — until the named board card lands and a marker replaces the entry.
  const AWAITING_CARD: Readonly<Record<string, string>> = {};

  /** The whole-run fact each awaiting rule is missing. */
  const AWAITING_FACT: Readonly<Record<string, RegExp>> = {};

  it.each(Object.entries(AWAITING_CARD))('%s reports incomplete (not clean) until %s', (rule) => {
    const entry = coverage.find((c) => c.ruleId === rule);
    expect(entry?.state).toBe('incomplete');
    expect(entry?.reason).toMatch(AWAITING_FACT[rule]);
  });

  // A producer that threw on a fixture file leaves its fact incomplete there,
  // and every row that file pins then tests the fallback, not the analysis.
  it('every fact is built for every fixture file: no rule reports a file it could not read', () => {
    const missing = coverage
      .filter((c) => /incomplete(?::| for \d+ file)/.test(c.reason ?? ''))
      .map((c) => `${c.ruleId} (${c.state}): ${c.reason}`);
    expect(missing).toEqual([]);
  });

  it('names the generated file it left out, rather than reporting it clean', () => {
    const gen = diagnostics.find((d) => d.kind === 'generated-excluded');
    expect(gen?.message).toContain('internal/pb/thing.pb.go');
  });

  // A fixture that is not valid Go (a redeclared type, a missing import)
  // tests nothing real: which declaration wins is then the analyzer's guess.
  // Checked when a Go toolchain is installed; skipped otherwise.
  it.skipIf(!hasGo())('the fixture is valid Go: it builds, vets, and is gofmt-clean', () => {
    const env = { ...process.env, GOTOOLCHAIN: 'local', GOFLAGS: '-mod=mod' };
    execFileSync('go', ['vet', './...'], { cwd: FIXTURE, env, stdio: 'pipe' });
    const unformatted = execFileSync('gofmt', ['-l', '.'], { cwd: FIXTURE, env, encoding: 'utf8' }).trim();
    expect(unformatted).toBe('');
  });

  it('every rule that declares it reads Go has a fixture row proving it', () => {
    const proven = new Set([
      ...EXPECTED.map(([rule]) => rule),
      ...MARKERS.filter((m) => m.want).map((m) => m.rule),
      ...Object.keys(PROVEN_BY_SPEC),
      ...Object.keys(AWAITING_CARD),
    ]);
    expect(readingGo.filter((id) => !proven.has(id)).sort()).toEqual([]);
  });

  const at = (m: Marker) => violations.filter((v) => v.rule === m.rule && path.relative(proj, v.file) === m.file && v.line === m.line);
  const near = (m: Marker) => violations.filter((v) => v.rule === m.rule && path.relative(proj, v.file) === m.file).map((v) => v.line);

  // A table whose only write is a statement the grammar rejects (lifecycle.go
  // QueueGizmo's MERGE) is not judged one-sided: the read is withheld, and the
  // unparsed statement is named as the cause in a diagnostic and in coverage.
  it('a table an unparsed statement names has no lifecycle verdict, and says why', () => {
    const withheld = (diagnostics as Array<{ kind?: string; file?: string; line?: number; details?: any }>)
      .filter((d) => d.kind === 'cannot-fire' && d.details?.cause === 'unparsed-statement')
      .map((d) => `${path.relative(proj, d.file ?? '')}:${d.line} ${d.details.table} ${d.details.affectedRules.join(',')}`);
    expect(withheld).toEqual(['data/lifecycle.go:161 gizmo_queue cross-domain/read-never-written']);
    const lifecycle = coverage.find((c) => c.ruleId === 'cross-domain/read-never-written');
    expect(lifecycle?.reason).toMatch(/1 query site\(s\) not judged: a statement naming the table could not be parsed/);
  });

  // A Go `+` operand is a value, not SQL: `FROM app.` + table + ` WHERE`
  // (repo.go Occupied) must never surface as a table named by source text.
  it('no finding names a table taken from Go source text', () => {
    const fragment = /Table '[^']*\+|'\s*\+\s*\w+\s*\+\s*'/;
    expect(violations.filter((v) => fragment.test(v.message)).map((v) => `${path.relative(proj, v.file)}:${v.line} ${v.rule}: ${v.message}`)).toEqual([]);
  });

  it('every marker names a rule the registry declares', () => {
    const known = new Set(MIGRATED_RULES.map((r) => r.id));
    expect(MARKERS.filter((m) => !known.has(m.rule)).map((m) => `${m.file}:${m.line} ${m.rule}`)).toEqual([]);
  });

  it('every want-not marker sits on a line a Go finding can land on', () => {
    const misplaced = MARKERS.filter((m) => !m.want && m.file.endsWith('.go')).filter((m) =>
      continuationLines(readFileSync(path.join(FIXTURE, m.file), 'utf-8')).has(m.line));
    expect(misplaced.map((m) => `${m.file}:${m.line} ${m.rule}`)).toEqual([]);
  });

  // A want-not on a rule that records candidates passes vacuously when the
  // line is never recognised as a site. Such a marker must be a candidate the
  // rule judged clean; a line that is deliberately not a site says
  // `no-candidate:` and must have none.
  const judged = (m: Marker) => candidates.filter((c) => c.ruleId === m.rule && path.relative(proj, c.file) === m.file && c.line === m.line);
  /** A marker's test label (`file:line`, the rule and the marker), for it.each. */
  const asCase = (m: Marker) => [`${m.file}:${m.line}`, m.rule, m] as const;

  it.each(MARKERS.filter((m) => !m.want && m.rule === 'sql-injection-risk').map(asCase))(
    '%s: %s judged the site', (_where, _rule, m) => {
      const dispositions = judged(m).map((c) => c.disposition);
      if (m.noCandidate) expect(dispositions).toEqual([]);
      else expect(dispositions).toContain('clean');
    });

  it.each(MARKERS.filter((m) => m.want).map(asCase))(
    '%s: want %s', (_where, _rule, m) => {
      // Exactly one: a rule that repeats a finding on one line is a defect too.
      expect(at(m).length, `${m.rule} reported on lines ${JSON.stringify(near(m))}`).toBe(1);
    });

  it.each(MARKERS.filter((m) => !m.want).map(asCase))(
    '%s: want-not %s', (_where, _rule, m) => {
      expect(at(m).map((v) => v.message)).toEqual([]);
    });

  it.each(EXPECTED)('%s reports %s (%s)', (rule, file, names) => {
    const hits = violations.filter((v) => v.rule === rule && path.relative(proj, v.file) === file && v.message.includes(names));
    expect(hits, `${rule} on ${file}; got ${JSON.stringify(violations.filter((v) => v.rule === rule).map((v) => v.message))}`).toHaveLength(1);
  });
});
