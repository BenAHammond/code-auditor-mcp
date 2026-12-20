/**
 * `code-audit init`: offer the rules a codebase already keeps without
 * exception, and write the ones the person accepts to .codeauditor.json.
 *
 * Offers are the held proposals (`heldProposals`: mined at support ≥ the
 * miner's minimum, mapped to engine-shaped rules, and run on today's code with
 * zero findings), the best-supported first, at most `limit`. Each is confirmed
 * one at a time. Accepted rules are merged into any existing config (its rules
 * kept, an id already present never written twice), the result validated as a
 * whole, and only then written. Without a terminal nothing is written: init
 * lists the offers and says how to choose.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CodeIndexDB } from '../codeIndexDB.js';
import { initParsers } from '../languages/index.js';
import { validateRulesConfig } from '../invariants/ruleValidator.js';
import { heldProposals } from './heldProposals.js';
import { hasImportGraph } from './boundaryMiner.js';
import { createAuditRunner } from '../auditRunner.js';
import { ruleDirectory, type ConventionRow, type ProposedRule } from './proposeRules.js';

/** How init talks to the person: whether a terminal is there, one yes/no at a time, and output. */
export interface InitIO {
  interactive: boolean;
  confirm(message: string): Promise<boolean>;
  log(line: string): void;
}

/** One offer: the rule as it would be written, and the cases it rests on. */
export interface InitOffer {
  rule: ProposedRule;
  support: number;
  /** The directory it covers, project-relative. */
  directory: string;
}

/** What init did. */
export interface InitOutcome {
  offered: InitOffer[];
  /** Ids of the rules written. */
  accepted: string[];
  /** The config path written, or null when nothing was written. */
  written: string | null;
}

/** Options for {@link runInit}. */
export interface InitOptions {
  /** Most offers to make (default 10). */
  limit?: number;
  /** The config object to start from when the project has none. */
  newConfig?: () => Record<string, unknown>;
}

const CONFIG_FILE = '.codeauditor.json';

/**
 * The conventions table. When nothing is mined yet, or the index has no import
 * graph (an `index sync` builds functions only), a full audit builds both and
 * mines, so module boundaries can be offered alongside naming.
 * @param projectRoot - The project.
 * @returns Every mined convention row.
 */
async function conventionRows(projectRoot: string): Promise<ConventionRow[]> {
  const db = CodeIndexDB.getInstance(undefined, projectRoot);
  await db.initialize();
  const read = () => db.rawDb.prepare('SELECT * FROM conventions ORDER BY domain, directory, confidence DESC').all() as ConventionRow[];
  let rows = read();
  if (rows.length === 0 || !hasImportGraph(db.rawDb)) {
    await initParsers();
    await createAuditRunner({ projectRoot }).run();
    rows = read();
  }
  return rows;
}

/**
 * The offers: held proposals, best-supported first, at most `limit`.
 * @param projectRoot - The project.
 * @param limit - Most offers.
 * @returns The offers.
 */
export async function initOffers(projectRoot: string, limit: number): Promise<InitOffer[]> {
  const held = await heldProposals(await conventionRows(projectRoot), projectRoot);
  return held.rules
    .map((rule) => ({ rule, support: held.support[rule.id] ?? 0, directory: ruleDirectory(rule) }))
    .sort((a, b) => b.support - a.support || a.rule.id.localeCompare(b.rule.id))
    .slice(0, limit);
}

/**
 * The rule as init writes it: its message names the rule's entry in
 * .codeauditor.json, so a finding points at what to edit or remove.
 * @param offer - An accepted offer.
 * @returns The rule to write.
 */
function ruleToWrite(offer: InitOffer): ProposedRule {
  if (offer.rule.kind === 'module-boundary') {
    const base = offer.rule.message.replace(/ \(\d+ files in .*\)\.$/, '.');
    return {
      ...offer.rule,
      message: `${base} Rule "${offer.rule.id}" in ${CONFIG_FILE}, written by code-audit init when no such import existed and ${offer.support} files imported the other way.`,
    };
  }
  const base = offer.rule.message.replace(/ \(all \d+ today do\)\.$/, '.');
  return {
    ...offer.rule,
    message: `${base} Rule "${offer.rule.id}" in ${CONFIG_FILE}, written by code-audit init when all ${offer.support} exports followed it.`,
  };
}

/**
 * The project's config, or a new one; a config that does not parse is an error, never overwritten.
 * @param file - The config path.
 * @param newConfig - The starting object when there is no config.
 * @returns The config object.
 */
function readConfig(file: string, newConfig: () => Record<string, unknown>): Record<string, unknown> {
  if (!existsSync(file)) return newConfig();
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Reported below with the file's name.
  }
  throw new Error(`${file} is not a JSON object; fix it before running init (nothing was written)`);
}

/**
 * Offer the rules that hold, confirm each, and write the accepted ones.
 * @param projectRoot - The project.
 * @param io - Terminal access.
 * @param options - Offer limit and the starting config.
 * @returns The offers, the ids written, and the file written (null when none).
 */
export async function runInit(projectRoot: string, io: InitIO, options: InitOptions = {}): Promise<InitOutcome> {
  const offered = await initOffers(projectRoot, options.limit ?? 10);
  if (offered.length === 0) {
    io.log('No rules to offer: no convention here holds for every case across 20 or more of them.');
    return { offered, accepted: [], written: null };
  }
  io.log(`Rules your code already keeps without exception (${offered.length}, most cases first):`);
  offered.forEach((o, i) => io.log(`  ${i + 1}. ${o.directory}/: ${o.rule.message.replace(/ \(all \d+ today do\)\.$/, '')}, ${o.support} cases [${o.rule.id}]`));
  if (!io.interactive) {
    io.log(`No terminal, so nothing was written. Run \`code-audit init\` in a terminal to choose which to enforce.`);
    return { offered, accepted: [], written: null };
  }
  const accepted: InitOffer[] = [];
  for (const offer of offered) {
    if (await io.confirm(`Enforce ${offer.directory}/: ${offer.rule.message.replace(/ \(all \d+ today do\)\.$/, '')} (${offer.support} cases)?`)) accepted.push(offer);
  }
  if (accepted.length === 0) {
    io.log('None accepted; nothing was written.');
    return { offered, accepted: [], written: null };
  }
  const file = path.join(projectRoot, CONFIG_FILE);
  const config = readConfig(file, options.newConfig ?? (() => ({ rules: [] })));
  const rules = Array.isArray(config.rules) ? [...(config.rules as Array<{ id?: unknown }>)] : [];
  const present = new Set(rules.map((r) => r?.id));
  const written = accepted.filter((o) => !present.has(o.rule.id)).map(ruleToWrite);
  const next = { ...config, rules: [...rules, ...written] };
  const errors = validateRulesConfig(next);
  if (errors.length > 0) {
    throw new Error(`the rules would not validate, so nothing was written: ${errors.map((e) => `${e.ruleId ?? '?'}: ${e.message}`).join('; ')}`);
  }
  writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  io.log(`Wrote ${written.length} rule(s) to ${file}: ${written.map((r) => r.id).join(', ')}. They gate every edit from now on.`);
  return { offered, accepted: written.map((r) => r.id), written: file };
}
