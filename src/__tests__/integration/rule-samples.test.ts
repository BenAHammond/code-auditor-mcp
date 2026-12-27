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
import { RULE_REGISTRY, type RuleSample } from '../../analyzers/ruleRegistry.js';
import { fakeGit, resetGit } from '../../../test/hermetic/git.js';
import { CASES } from './samples/index.js';
import type { CaseSample } from './samples/types.js';

type Violation = { rule?: string; file: string; line?: number; message: string; suggestion?: string };

/** Rules whose code can be right as it stands: their fix must name the dismiss path. */
const JUDGMENT_RULES = ['solid/class-size', 'solid/method-complexity', 'dry/duplicate', 'dry/similar-expression', 'circular-dependency', 'parameter-count', 'switch-size'];

/** The extension a sample is written in, when it names no `path`. */
function extFor(code: string): string {
  const t = code.trimStart();
  if (/^package \w+/m.test(code)) return 'go';
  if (/^[{[]/.test(t)) {
    try { JSON.parse(t); return 'json'; } catch { /* not JSON */ }
  }
  const tsWords = /\b(interface|type|export|const|let|var|function|import|class|return|await)\b/;
  if (!tsWords.test(t) && /^[.#@:a-z][^{(=]*\{[^}]*:[^}]*;/is.test(t)) return 'css';
  if (/<[A-Za-z][^>]*>/.test(code)) return 'tsx';
  return 'ts';
}

/** Opt-in rules switched on for the sample projects: each rule is judged only on its own samples. */
const SAMPLE_CONFIG = { analyzerConfigs: { documentation: { fileHeaders: true }, react: { requirePropTypes: true, requireMemoization: true } } };

/** The packages the samples import, declared so undeclared-import judges only its own samples. */
const SAMPLE_DEPENDENCIES = { react: '^18.0.0', 'react-dom': '^18.0.0', 'prop-types': '^15.0.0', vitest: '^1.0.0', zod: '^3.0.0', 'better-sqlite3': '^11.0.0', 'styled-components': '^6.0.0', 'drizzle-orm': '^0.36.0', '@cloudflare/workers-types': '^4.0.0' };

const slug = (rule: string): string => rule.replace(/[^a-z0-9]+/gi, '_');
/** One sample: its file, its directory (a finding anywhere in it is the sample's), its companions. */
interface Site { rule: string; kind: 'invalid' | 'valid'; file: string; home: string; companions: string[]; before?: string; root?: string; name?: string; count?: number; mentions?: readonly string[]; at?: { line: number; column?: number }; registry?: boolean; resolution?: unknown }
const sites: Site[] = [];
let dir = '';
let violations: Violation[] = [];
/** The full audits' findings alone: a case's `count` is judged on these, not doubled by the edit audit. */
let fullViolations: Violation[] = [];
/** Every "fact … incomplete" coverage reason a run reported: a producer threw
 *  (or a parse dropped) on a sample, so some rule judged it on partial facts. */
const incompleteFacts: string[] = [];
const noteIncomplete = <T,>(result: T): T => {
  const coverage = (result as { metadata?: { coverage?: { ruleId: string; reason?: string }[] } }).metadata?.coverage;
  // No coverage at all would make this guard vacuous: say so instead.
  if (!coverage) incompleteFacts.push('(run returned no metadata.coverage)');
  for (const c of coverage ?? []) {
    if (c.reason && /^fact ".*" incomplete/.test(c.reason)) incompleteFacts.push(`${c.ruleId}: ${c.reason}`);
  }
  return result;
};

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-rule-samples-')));
  // Opt-in rules are switched on; each rule is judged only on its own samples.
  const project = (root: string, config: Record<string, Record<string, unknown>> = {}, dependencies: Readonly<Record<string, string>> = SAMPLE_DEPENDENCIES): void => {
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'samples', type: 'module', dependencies }));
    const analyzerConfigs: Record<string, Record<string, unknown>> = { ...SAMPLE_CONFIG.analyzerConfigs };
    // A threshold a sample changes needs a rationale (Spec 36 R5): the sample's own decision is it.
    const rationales: Record<string, string> = {};
    for (const [ns, values] of Object.entries(config)) {
      analyzerConfigs[ns] = { ...analyzerConfigs[ns], ...values };
      for (const key of Object.keys(values)) rationales[`${ns}.${key}`] = 'set by this rule sample';
    }
    writeFileSync(path.join(root, '.codeauditor.json'), JSON.stringify({ analyzerConfigs, rationales }));
  };
  project(dir);
  const own: Site[] = [];
  for (const [rule, entry] of Object.entries(RULE_REGISTRY)) {
    for (const kind of ['invalid', 'valid'] as const) {
      // The registry's canonical samples, then the rule's regression cases.
      const canonical = entry.samples?.[kind] ?? [];
      const samples: readonly (RuleSample | CaseSample)[] = [...canonical, ...(CASES[rule]?.[kind] ?? [])];
      samples.forEach((sample, i) => {
        // A project-wide sample is its own project, beside the shared one.
        const root = sample.ownProject ? path.join(path.dirname(dir), `${path.basename(dir)}-${slug(rule)}-${kind}${i}`) : dir;
        if (sample.ownProject) project(root, sample.config, sample.dependencies);
        const home = sample.ownProject ? 'src' : `src/${slug(rule)}/${kind}${i}`;
        const rel = `${home}/${sample.path ?? `sample.${extFor(sample.code)}`}`;
        const write = (file: string, text: string): void => {
          mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          writeFileSync(path.join(root, file), text);
        };
        write(rel, sample.code);
        for (const [name, text] of Object.entries(sample.files ?? {})) write(`${home}/${name}`, text);
        const companions = Object.keys(sample.files ?? {}).map((name) => `${home}/${name}`);
        const asCase = sample as Partial<CaseSample>;
        const site: Site = {
          rule, kind, file: rel, home, companions,
          ...(sample.before !== undefined ? { before: sample.before } : {}),
          ...(sample.ownProject ? { root } : {}),
          ...(asCase.name ? { name: asCase.name } : {}),
          ...(asCase.count !== undefined ? { count: asCase.count } : {}),
          ...(asCase.mentions ? { mentions: asCase.mentions } : {}),
          ...(asCase.at ? { at: asCase.at } : {}),
          ...(i < canonical.length ? { registry: true } : {}),
          ...((sample as RuleSample).resolution !== undefined ? { resolution: (sample as RuleSample).resolution } : {}),
        };
        (sample.ownProject ? own : sites).push(site);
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
  const full = collect(noteIncomplete(await runAudit({ projectRoot: dir } as never)));
  // The edit adds every line of every sample (a diff against an empty HEAD).
  // A sample with a `before` replaces that content; any other adds every line.
  const sources = new Map(sites.flatMap((s) => [s.file, ...s.companions]).map((f) => [f, readFileSync(path.join(dir, f), 'utf-8')]));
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
  const edited = collect(noteIncomplete(await runAudit({ projectRoot: dir, scope: [...sources.keys()].map((f) => path.join(dir, f)), writeToLedger: false } as never)));
  resetGit();
  violations = [...full, ...edited];
  fullViolations = [...full];
  // Each own-project sample: a full audit of its root; its files keyed apart by root.
  for (const site of own) {
    const root = site.root as string;
    const found = Object.values((noteIncomplete(await runAudit({ projectRoot: root } as never)) as { analyzerResults?: Record<string, { violations?: Violation[] }> }).analyzerResults ?? {})
      .flatMap((a) => a.violations ?? []);
    const keyed = found.map((v) => ({ ...v, file: `${root}:${path.relative(root, v.file)}` }));
    violations.push(...keyed);
    fullViolations.push(...keyed);
    sites.push({ ...site, file: `${root}:${site.file}`, home: `${root}:${site.home}` });
  }
}, 300_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  for (const s of sites) if (s.root) rmSync(s.root, { recursive: true, force: true });
});

/**
 * Rules whose samples don't yet prove them on their own. Most need a second
 * input the single-file sample format can't carry (a schema/data pair, a DB
 * schema, a conventions corpus, a before/after diff, a coverage file, a
 * package.json); some samples are wrong as written. Each is asserted to still
 * fail, so a rule that starts passing must come off this list.
 */
const PENDING: ReadonlySet<string> = new Set([
  'cross-domain/uncovered-risk',
  'dry/diverging-clone',
]);

const fired = (s: Site): boolean => violations.some((v) => v.rule === s.rule && v.file.startsWith(`${s.home}/`));
/** What a case's findings fail to show: a wrong count, a missing mention. */
const caseGaps = (s: Site): string[] => {
  if (s.kind !== 'invalid') return [];
  const all = violations.filter((v) => v.rule === s.rule && v.file.startsWith(`${s.home}/`));
  // A whole-file rule's findings are counted from the full audit; an
  // edit-scoped rule fires only in the edit audit, so those are its count.
  const whole = fullViolations.filter((v) => v.rule === s.rule && v.file.startsWith(`${s.home}/`));
  const own = whole.length > 0 ? whole : all;
  const gaps: string[] = [];
  if (s.count !== undefined && own.length !== s.count) gaps.push(`raised ${own.length}, not ${s.count}`);
  for (const m of s.mentions ?? []) if (!all.some((v) => `${v.message}\n${v.suggestion ?? ''}`.includes(m))) gaps.push(`never says "${m}"`);
  if (s.at) {
    const onFile = own.filter((v) => v.file === s.file);
    if (onFile.length === 0) gaps.push(`no finding on ${s.file} to locate`);
    for (const v of onFile) {
      if (v.line !== s.at.line || (s.at.column !== undefined && v.column !== s.at.column)) {
        gaps.push(`at ${v.line}:${v.column}, not ${s.at.line}${s.at.column !== undefined ? `:${s.at.column}` : ''}`);
      }
    }
  }
  return gaps;
};
/** `value` as JSON with its object keys sorted, so two equal values compare equal. */
const canonicalJson = (value: unknown): string => JSON.stringify(value ?? null, (_k, v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
const proven = (rule: string): boolean => {
  const own = sites.filter((s) => s.rule === rule);
  return own.some((s) => s.kind === 'invalid') && own.every((s) => (s.kind === 'invalid') === fired(s));
};

describe('every rule\'s samples, through a real audit', () => {
  it('every regression case names a registered rule (a case under any other key never runs)', () => {
    expect(Object.keys(CASES).filter((rule) => !(rule in RULE_REGISTRY))).toEqual([]);
  });

  // The sample files sit outside the typechecked tree, so a misspelled key —
  // or a count/mentions/at on a valid case, which the harness never reads —
  // would pass silently, looking like a check that asserts nothing.
  it('every sample carries only fields the harness reads for its kind', () => {
    const shared = ['code', 'path', 'files', 'before', 'ownProject', 'config', 'dependencies'];
    const allowed = {
      valid: new Set([...shared, 'nearMiss']),
      invalid: new Set([...shared, 'resolution']),
    };
    const caseOnly = { valid: ['name'], invalid: ['name', 'count', 'mentions', 'at'] };
    const stray: string[] = [];
    const check = (rule: string, kind: 'valid' | 'invalid', sample: object, isCase: boolean, label: string): void => {
      for (const key of Object.keys(sample)) {
        if (allowed[kind].has(key) || (isCase && caseOnly[kind].includes(key))) continue;
        stray.push(`${rule} ${kind} [${label}]: ${key}`);
      }
    };
    for (const [rule, entry] of Object.entries(RULE_REGISTRY)) {
      for (const kind of ['valid', 'invalid'] as const) {
        (entry.samples?.[kind] ?? []).forEach((s, i) => check(rule, kind, s, false, `registry #${i}`));
      }
    }
    for (const [rule, cases] of Object.entries(CASES)) {
      for (const kind of ['valid', 'invalid'] as const) {
        for (const c of cases[kind] ?? []) check(rule, kind, c, true, c.name);
      }
    }
    expect(stray).toEqual([]);
  });

  it('every registered rule declares samples', () => {
    const rules = new Set(sites.map((s) => s.rule));
    expect(Object.keys(RULE_REGISTRY).filter((r) => !rules.has(r))).toEqual([]);
  });

  it('each invalid sample raises its rule and no valid sample does', () => {
    const failing = [...new Set(sites.map((s) => s.rule))].filter((r) => !PENDING.has(r) && !proven(r)).map((rule) => {
      const own = sites.filter((s) => s.rule === rule);
      const label = (s: Site): string => (s.name ? `${s.file} [${s.name}]` : s.file);
      const missed = own.filter((s) => s.kind === 'invalid' && !fired(s)).map((s) => `missed ${label(s)}`);
      const wrong = own.filter((s) => s.kind === 'valid' && fired(s)).map((s) => `fired on ${label(s)}`);
      return `${rule}: ${[...missed, ...wrong].join(', ')}`;
    });
    expect(failing).toEqual([]);
  });

  // A resolution is identified by its action and the symbols it names: its
  // files and lines are the audit's own paths, and its summary's wording is
  // checked by the cases' mentions.
  it('each resolvable rule\'s registry invalid sample declares the action and symbols its finding\'s resolution carries', () => {
    const identity = (r: unknown): string => {
      const { action, symbols } = (r ?? {}) as { action?: string; symbols?: string[] };
      return canonicalJson({ action, symbols });
    };
    const wrong = sites.filter((s) => s.kind === 'invalid' && s.registry && RULE_REGISTRY[s.rule].resolvable && !PENDING.has(s.rule))
      .flatMap((s) => {
        const carried = violations.filter((v) => v.rule === s.rule && v.file.startsWith(`${s.home}/`))
          .map((v) => identity((v as { resolution?: unknown }).resolution));
        const declared = s.resolution === undefined ? 'nothing' : identity(s.resolution);
        return carried.includes(declared) ? [] : [`${s.rule} ${s.file}: declares ${declared}; its finding carries ${carried.join(' | ') || 'nothing'}`];
      });
    expect(wrong).toEqual([]);
  });

  it('each regression case shows its count and its mentions', () => {
    expect(sites.filter((s) => caseGaps(s).length > 0).map((s) => `${s.rule} [${s.name ?? s.file}]: ${caseGaps(s).join('; ')}`)).toEqual([]);
  });

  it('a pending rule that now passes comes off the pending list', () => {
    expect([...PENDING].filter((r) => proven(r))).toEqual([]);
  });

  it('each rule ships a near-miss valid sample', () => {
    expect(Object.entries(RULE_REGISTRY).filter(([, e]) => !e.samples?.valid.some((v) => v.nearMiss)).map(([id]) => id)).toEqual([]);
  });

  it('every finding a sample raises tells the agent what to do', () => {
    const onSamples = violations.filter((v) => sites.some((s) => v.file.startsWith(`${s.home}/`)));
    expect(onSamples.length).toBeGreaterThan(50);
    expect([...new Set(onSamples.filter((v) => !v.suggestion?.trim()).map((v) => v.rule))].sort()).toEqual([]);
  });

  it('judgment rules name the dismiss path', () => {
    const bare = violations.filter((v) => JUDGMENT_RULES.includes(v.rule ?? '') && sites.some((s) => v.file.startsWith(`${s.home}/`)))
      .filter((v) => !/code-audit dismiss <fingerprint> --reason/.test(v.suggestion ?? ''));
    expect([...new Set(bare.map((v) => v.rule))].sort()).toEqual([]);
  });

  it('no producer fails on a sample: every rule judged complete facts', () => {
    // Paths shortened to the file name (each run's root is a fresh temp dir).
    expect([...new Set(incompleteFacts.map((r) => r.replace(/\/\S*\/([^/\s]+)$/, '$1')))]).toEqual([]);
  });

  it('the pending list names only registered rules', () => {
    expect([...PENDING].filter((r) => !(r in RULE_REGISTRY))).toEqual([]);
  });
});
