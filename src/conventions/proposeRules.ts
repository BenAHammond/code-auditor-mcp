/**
 * Turn mined conventions into `.codeauditor.json` invariant rules that the
 * rule engine runs exactly as written.
 *
 * A candidate comes from a convention the miner found without exception
 * (confidence 1, support ≥ minCorpus). The miner counts one export kind at a
 * time (components, functions, ...), while a naming rule judges every export
 * in its directory, so a candidate is offered only after the rule engine
 * itself has run it on today's code and it reported nothing
 * (`keepRulesThatHold`). Only naming conventions become candidates: no rule
 * kind says "imports of X here use the default form", and writing that as an
 * import-ban would ban the module instead.
 */
import path from 'node:path';
import { EXPORT_KINDS, type ExportKind } from '../invariants/types.js';
import { DEFAULT_BOUNDARY_THRESHOLDS } from './boundaryMiner.js';
import { DEFAULT_CONVENTIONS_CONFIG } from '../analyzers/universal/UniversalConventionsAnalyzer.js';

/** A mined convention row, as stored in the `conventions` table. */
export interface ConventionRow {
  domain: string;
  pattern?: string | null;
  directory?: string | null;
  support?: number | null;
  total_cases?: number | null;
  confidence?: number | null;
  /** The export kind the convention was mined over (Spec 22 R5.1); null on rows from before kinds. */
  export_kind?: string | null;
  /** module-boundary: the directory that does not import `consequent`. */
  antecedent?: string | null;
  /** module-boundary: the directory `antecedent` does not import. */
  consequent?: string | null;
}

/** A naming invariant rule in the shape the engine and schema accept. */
export interface ProposedNamingRule {
  id: string;
  kind: 'naming';
  severity: 'high';
  message: string;
  path: string;
  exports: string;
  /** The one export kind the convention was mined over: the rule judges only that population. */
  exportKinds?: ExportKind[];
}

/** A module-boundary invariant rule in the shape the engine and schema accept. */
export interface ProposedBoundaryRule {
  id: string;
  kind: 'module-boundary';
  severity: 'high';
  message: string;
  from: string;
  to: string;
}

/** Any rule `proposeRules` emits. */
export type ProposedRule = ProposedNamingRule | ProposedBoundaryRule;

/** The directory a proposed rule covers, project-relative (`.` for the root). */
export function ruleDirectory(rule: ProposedRule): string {
  const glob = rule.kind === 'naming' ? rule.path : rule.from;
  return glob.replace(/\/\*\*?$/, '').replace(/^\*\*?$/, '.');
}

/** What `proposeRules` returns: the rules, and why other conventions were left out. */
export interface ProposalResult {
  rules: ProposedRule[];
  /** Conventions mined but not proposed, by reason. */
  skipped: { notMappable: number; notUniversal: number; outsideProject: number };
  /** Each rule's support (the cases it rests on), by rule id: kept off the rule, which the schema closes. */
  support: Record<string, number>;
}

/** How a message names each export kind's population. */
const KIND_NOUN: Record<ExportKind, string> = { 'react-component': 'components', hook: 'hooks', function: 'functions' };

/** Regexes for the casings the naming miner reports. */
const CASING_REGEX: Record<string, string> = {
  PascalCase: '^[A-Z][a-zA-Z0-9]*$',
  camelCase: '^[a-z][a-zA-Z0-9]*$',
  UPPER_SNAKE: '^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$',
  snake_case: '^[a-z][a-z0-9]*(_[a-z0-9]+)*$',
  'kebab-case': '^[a-z][a-z0-9]*(-[a-z0-9]+)*$',
};

/**
 * Escape picomatch metacharacters so a directory such as `app/[locale]`
 * matches itself rather than a character class.
 * @param segment - A literal path.
 * @returns The path with glob metacharacters backslash-escaped.
 */
export function escapeGlob(segment: string): string {
  return segment.replace(/[\\*?[\](){}!+@|]/g, '\\$&');
}

/**
 * Build the rule id for a directory's naming convention.
 * @param relDir - The project-relative directory (posix separators).
 * @param taken - Ids already used, to keep ids unique.
 * @returns A unique, readable id.
 */
function ruleId(relDir: string, taken: Set<string>, kind?: ExportKind): string {
  const dirSlug = relDir === '.' ? 'root' : relDir.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  const slug = kind ? `${dirSlug || 'root'}-${KIND_NOUN[kind].replace(/ /g, '-')}` : dirSlug;
  let id = `naming-${slug || 'root'}`;
  for (let n = 2; taken.has(id); n++) id = `naming-${slug}-${n}`;
  taken.add(id);
  return id;
}

/** Least importing files a mined boundary rests on (the miner's own threshold). */
const BOUNDARY_MIN_IMPORTERS = DEFAULT_BOUNDARY_THRESHOLDS.minImporters;

/**
 * A stable, unique id for a boundary between two project-relative directories.
 * @param guarded - The directory that must not import.
 * @param forbidden - The directory it must not import.
 * @param taken - Ids already used; the new id is added.
 * @returns The id.
 */
function boundaryId(guarded: string, forbidden: string, taken: Set<string>): string {
  const slug = (d: string): string => d.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'root';
  const base = `boundary-${slug(guarded)}-not-${slug(forbidden)}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

/**
 * Propose engine-runnable invariant rules from mined conventions.
 * @param rows - Rows of the `conventions` table.
 * @param projectRoot - The project root the index belongs to; directories are made relative to it.
 * @param minSupport - The least number of cases a proposal rests on.
 * @returns The proposed rules and the counts of conventions left out.
 */
export function proposeRules(rows: readonly ConventionRow[], projectRoot: string, minSupport = DEFAULT_CONVENTIONS_CONFIG.minCorpus): ProposalResult {
  const rules: ProposedRule[] = [];
  const skipped = { notMappable: 0, notUniversal: 0, outsideProject: 0 };
  const taken = new Set<string>();
  const supportById: Record<string, number> = {};
  /** A directory as a project-relative path, or null when it lies outside the project. */
  const relative = (dir: string): string | null => {
    const rel = path.isAbsolute(dir) ? path.relative(projectRoot, dir) : dir;
    const relDir = (rel || '.').split(path.sep).join('/');
    return relDir === '..' || relDir.startsWith('../') || path.isAbsolute(relDir) ? null : relDir;
  };
  for (const row of rows) {
    if (row.domain === 'module-boundary') {
      const support = row.support ?? 0;
      if (!row.antecedent || !row.consequent) { skipped.notMappable++; continue; }
      if (support < BOUNDARY_MIN_IMPORTERS) { skipped.notUniversal++; continue; }
      const guarded = relative(row.antecedent);
      const forbidden = relative(row.consequent);
      if (!guarded || !forbidden || guarded === '.' || forbidden === '.') { skipped.outsideProject++; continue; }
      const id = boundaryId(guarded, forbidden, taken);
      supportById[id] = support;
      rules.push({
        id,
        kind: 'module-boundary',
        severity: 'high',
        message: `${guarded}/ does not import ${forbidden}/ (${support} files in ${forbidden}/ import ${guarded}/; none import the other way).`,
        from: `${escapeGlob(guarded)}/**`,
        to: `${escapeGlob(forbidden)}/**`,
      });
      continue;
    }
    const regex = row.domain === 'naming' && row.pattern ? CASING_REGEX[row.pattern] : undefined;
    if (!regex || !row.directory) { skipped.notMappable++; continue; }
    const support = row.support ?? 0;
    if ((row.confidence ?? 0) < 1 || support < minSupport) { skipped.notUniversal++; continue; }
    const rel = path.isAbsolute(row.directory) ? path.relative(projectRoot, row.directory) : row.directory;
    const relDir = (rel || '.').split(path.sep).join('/');
    if (relDir === '..' || relDir.startsWith('../') || path.isAbsolute(relDir)) { skipped.outsideProject++; continue; }
    const kind = (EXPORT_KINDS as readonly string[]).includes(row.export_kind ?? '') ? row.export_kind as ExportKind : undefined;
    const id = ruleId(relDir, taken, kind);
    supportById[id] = support;
    rules.push({
      id,
      kind: 'naming',
      severity: 'high',
      message: `${kind ? `Exported ${KIND_NOUN[kind]}` : 'Exports'} in ${relDir}/ use ${row.pattern} (all ${support} today do).`,
      path: relDir === '.' ? '*' : `${escapeGlob(relDir)}/*`,
      exports: regex,
      ...(kind && { exportKinds: [kind] }),
    });
  }
  return { rules, skipped, support: supportById };
}

/** A candidate the engine rejected, with how many existing exports it reported. */
export interface DroppedRule {
  rule: ProposedRule;
  findings: number;
  /** One reported location, so the person can see why. */
  example?: string;
}

/**
 * Keep the candidates the rule engine reports nothing for on today's code.
 * @param candidates - Rules from `proposeRules`.
 * @param findings - The invariants findings of an audit run with exactly these candidates as its rules.
 * @returns The rules that hold, and those that would report existing code.
 */
export function keepRulesThatHold(
  candidates: readonly ProposedRule[],
  findings: ReadonlyArray<{ rule?: string; file?: string; line?: number }>,
): { held: ProposedRule[]; dropped: DroppedRule[] } {
  const byRule = new Map<string, Array<{ file?: string; line?: number }>>();
  for (const f of findings) {
    if (!f.rule) continue;
    const list = byRule.get(f.rule) ?? [];
    list.push(f);
    byRule.set(f.rule, list);
  }
  const held: ProposedRule[] = [];
  const dropped: DroppedRule[] = [];
  for (const rule of candidates) {
    const hits = byRule.get(rule.id);
    if (!hits || hits.length === 0) { held.push(rule); continue; }
    const first = hits[0];
    dropped.push({ rule, findings: hits.length, ...(first.file && { example: `${first.file}${first.line ? `:${first.line}` : ''}` }) });
  }
  return { held, dropped };
}
