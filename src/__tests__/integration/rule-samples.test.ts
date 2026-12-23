/**
 * Every rule's own samples, end to end: each rule's `invalid` samples and
 * `valid` samples (ruleRegistry, Spec 37 R3) are written into one project,
 * one real audit runs over it, and each invalid sample must raise its rule
 * while each valid sample must not.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runAudit } from '../../auditRunner.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { fakeGit, resetGit } from '../../../test/hermetic/git.js';

type Violation = { rule?: string; file: string; line?: number; message: string; suggestion?: string };

/** Rules whose code can be right as it stands: their fix must name the dismiss path. */
const JUDGMENT_RULES = ['solid/class-size', 'solid/method-complexity', 'dry/duplicate', 'dry/similar-expression', 'circular-dependency', 'parameter-count', 'switch-size'];

/** The extension a sample is written in. */
function extFor(code: string): string {
  const t = code.trimStart();
  if (/^package \w+/m.test(code) && /\bfunc\b/.test(code)) return 'go';
  if (/^[{[]/.test(t) && !/\bconst\b|\bfunction\b/.test(t)) return 'json';
  if (/^[.#@a-z][^{(=;]*\{[^}]*:[^}]*;/is.test(t) && !/\b(const|let|function|import|class)\b/.test(t)) return 'css';
  if (/<[A-Za-z][^>]*>/.test(code)) return 'tsx';
  return 'ts';
}

const slug = (rule: string): string => rule.replace(/[^a-z0-9]+/gi, '_');
interface Site { rule: string; kind: 'invalid' | 'valid'; file: string; before?: string }
const sites: Site[] = [];
let dir = '';
let violations: Violation[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-rule-samples-')));
  writeFileSync(path.join(dir, 'package.json'), '{"name":"samples","type":"module"}\n');
  // Opt-in rules are switched on; each rule is judged only on its own samples.
  writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify({ analyzerConfigs: { documentation: { fileHeaders: true } } }));
  for (const [rule, entry] of Object.entries(RULE_REGISTRY)) {
    for (const kind of ['invalid', 'valid'] as const) {
      (entry.samples?.[kind] ?? []).forEach((sample, i) => {
        const home = `src/${slug(rule)}/${kind}${i}`;
        const rel = `${home}/${sample.path ?? `sample.${extFor(sample.code)}`}`;
        const write = (file: string, text: string): void => {
          mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
          writeFileSync(path.join(dir, file), text);
        };
        write(rel, sample.code);
        for (const [name, text] of Object.entries(sample.files ?? {})) write(`${home}/${name}`, text);
        sites.push({ rule, kind, file: rel, ...(sample.before !== undefined ? { before: sample.before } : {}) });
      });
    }
  }
  const collect = (result: unknown): Violation[] =>
    Object.values((result as { analyzerResults?: Record<string, { violations?: Violation[] }> }).analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .map((v) => ({ ...v, file: path.relative(dir, v.file) }));
  // A full audit judges whole files; an edit-scoped rule (debugger-statement,
  // floating-promise …) judges the lines an edit adds, so a second audit
  // judges an edit that adds every line of every sample.
  const full = collect(await runAudit({ projectRoot: dir } as never));
  // The edit adds every line of every sample (a diff against an empty HEAD).
  // A sample with a `before` replaces that content; any other adds every line.
  const sources = new Map(sites.map((s) => [s.file, readFileSync(path.join(dir, s.file), 'utf-8')]));
  const before = new Map(sites.filter((s) => s.before !== undefined).map((s) => [s.file, s.before as string]));
  const diff = [...sources].map(([rel, text]) => {
    const lines = text.split('\n');
    const old = before.get(rel)?.split('\n') ?? [];
    return [`diff --git a/${rel} b/${rel}`, `--- a/${rel}`, `+++ b/${rel}`, `@@ -${old.length ? `1,${old.length}` : '0,0'} +1,${lines.length} @@`,
      ...old.map((l) => `-${l}`), ...lines.map((l) => `+${l}`)].join('\n');
  }).join('\n') + '\n';
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse') return `${'a'.repeat(40)}\n`;
    if (args[0] === 'diff' && args.includes('--name-only')) return `${[...sources.keys()].join('\n')}\n`;
    if (args[0] === 'diff' && args.includes('-U0')) return diff;
    if (args[0] === 'show' && args[1]?.startsWith('HEAD:')) return before.get(args[1].slice(5)) ?? '';
    return '';
  });
  const edited = collect(await runAudit({ projectRoot: dir, scope: [...sources.keys()].map((f) => path.join(dir, f)), writeToLedger: false } as never));
  resetGit();
  violations = [...full, ...edited];
}, 300_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/**
 * Rules whose samples don't yet prove them on their own. Most need a second
 * input the single-file sample format can't carry (a schema/data pair, a DB
 * schema, a conventions corpus, a before/after diff, a coverage file, a
 * package.json); some samples are wrong as written. Each is asserted to still
 * fail, so a rule that starts passing must come off this list.
 */
const PENDING: ReadonlySet<string> = new Set([
  'above-maximum',
  'accessibility',
  'below-minimum',
  'circular-dependency',
  'conventions/error-handling',
  'conventions/export-shape',
  'conventions/import-form',
  'conventions/naming',
  'conventions/usage-pair',
  'cross-domain/multi-table-write',
  'cross-domain/no-validator-reachable',
  'cross-domain/read-never-written',
  'cross-domain/uncovered-risk',
  'cross-domain/written-never-read',
  'dry/diverging-clone',
  'enum-mismatch',
  'extra-field',
  'fixture-special-case',
  'flaky-mask',
  'hooks-naming',
  'import-organization',
  'import-style',
  'interface-size',
  'invalid-format',
  'invalid-range',
  'invalid-type',
  'missing-field',
  'missing-org-filter',
  'missing-props',
  'missing-required-field',
  'missing-schema-declaration',
  'mocked-subject',
  'no-error-boundary',
  'orphaned-nodes',
  'pattern-mismatch',
  'performance',
  'raw-element',
  'schema-field-mismatch',
  'stale-table-reference',
  'string-too-long',
  'string-too-short',
  'struct-size',
  'styles/mechanism-fragmentation',
  'styles/mechanism-mixing',
  'styles/off-scale',
  'styles/token-bypass',
  'styles/undefined-class',
  'styles/value-drift',
  'styles/z-index-sprawl',
  'tight-coupling',
  'too-few-items',
  'too-many-items',
  'type-mismatch',
  'undeclared-import',
  'undefined-required-field',
  'unexpected-property',
  'unknown-table',
  'unreferenced-module',
  'weakened-config',
  'weakened-test',
]);

const fired = (s: Site): boolean => violations.some((v) => v.rule === s.rule && v.file === s.file);
const proven = (rule: string): boolean => {
  const own = sites.filter((s) => s.rule === rule);
  return own.some((s) => s.kind === 'invalid') && own.every((s) => (s.kind === 'invalid') === fired(s));
};

describe('every rule\'s samples, through a real audit', () => {
  it('every registered rule declares samples', () => {
    const rules = new Set(sites.map((s) => s.rule));
    expect(Object.keys(RULE_REGISTRY).filter((r) => !rules.has(r))).toEqual([]);
  });

  it('each invalid sample raises its rule and no valid sample does', () => {
    const failing = [...new Set(sites.map((s) => s.rule))].filter((r) => !PENDING.has(r) && !proven(r)).map((rule) => {
      const own = sites.filter((s) => s.rule === rule);
      const missed = own.filter((s) => s.kind === 'invalid' && !fired(s)).map((s) => `missed ${s.file}`);
      const wrong = own.filter((s) => s.kind === 'valid' && fired(s)).map((s) => `fired on ${s.file}`);
      return `${rule}: ${[...missed, ...wrong].join(', ')}`;
    });
    expect(failing).toEqual([]);
  });

  it('a pending rule that now passes comes off the pending list', () => {
    expect([...PENDING].filter((r) => proven(r))).toEqual([]);
  });

  it('each rule ships a near-miss valid sample', () => {
    expect(Object.entries(RULE_REGISTRY).filter(([, e]) => !e.samples?.valid.some((v) => v.nearMiss)).map(([id]) => id)).toEqual([]);
  });

  it('every finding a sample raises tells the agent what to do', () => {
    const onSamples = violations.filter((v) => sites.some((s) => s.file === v.file));
    expect(onSamples.length).toBeGreaterThan(50);
    expect([...new Set(onSamples.filter((v) => !v.suggestion?.trim()).map((v) => v.rule))].sort()).toEqual([]);
  });

  it('judgment rules name the dismiss path', () => {
    const bare = violations.filter((v) => JUDGMENT_RULES.includes(v.rule ?? '') && sites.some((s) => s.file === v.file))
      .filter((v) => !/code-audit dismiss <fingerprint> --reason/.test(v.suggestion ?? ''));
    expect([...new Set(bare.map((v) => v.rule))].sort()).toEqual([]);
  });

  it('the pending list names only registered rules', () => {
    expect([...PENDING].filter((r) => !(r in RULE_REGISTRY))).toEqual([]);
  });
});
