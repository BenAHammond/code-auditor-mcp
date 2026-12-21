/**
 * Secret candidates from dotenv files (`.env`, `.env.test`, `prod.env`).
 *
 * A committed env file is the most direct way a credential reaches a
 * repository: `DB_PASSWORD=…` on one line, no code around it. Each
 * `KEY=value` line becomes an `assignment` candidate, so the hardcoded-secret
 * rule judges it exactly as it judges `const DB_PASSWORD = '…'` — by the key's
 * name, the value's format, and the placeholder checks.
 */
import type { ParsedFile } from './types.js';
import type { SecretCandidate } from '../facts/security.js';

/** `KEY=value`, optionally after `export`. Keys follow the dotenv convention. */
const ASSIGNMENT = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/;

/** A line that sets a non-empty value, by the loosest reading: anything that is
 *  not blank or a comment and has text after an `=`. The completeness check
 *  compares this against the lines the parser turned into candidates. */
function setsAValue(line: string): boolean {
  const t = line.trim();
  if (t === '' || t.startsWith('#')) return false;
  const eq = t.indexOf('=');
  return eq > 0 && t.slice(eq + 1).trim() !== '' && !t.slice(eq + 1).trim().startsWith('#');
}

/** The value as dotenv reads it: quotes stripped, or for an unquoted value,
 *  everything before an inline ` #` comment. */
function dotenvValue(raw: string): string {
  const t = raw.trim();
  const quote = t[0];
  if ((quote === '"' || quote === "'" || quote === '`') && t.indexOf(quote, 1) > 0) return t.slice(1, t.indexOf(quote, 1));
  const comment = t.search(/\s#/);
  return (comment >= 0 ? t.slice(0, comment) : t).trim();
}

/**
 * One `assignment` candidate per `KEY=value` line that sets a value.
 *
 * @param file The env file, read as text.
 * @returns The candidates, in line order.
 */
export function extractEnvSecretCandidates(file: ParsedFile): SecretCandidate[] {
  const out: SecretCandidate[] = [];
  file.source.split(/\r?\n/).forEach((line, i) => {
    if (!setsAValue(line)) return;
    const m = ASSIGNMENT.exec(line);
    if (!m) return;
    const value = dotenvValue(m[3]);
    if (value === '') return;
    out.push({ position: 'assignment', name: m[2], value, file: file.file, line: i + 1, column: m[1].length + 1, endLine: i + 1 });
  });
  return out;
}

/**
 * How many lines set a value, read independently of the parser, so a line the
 * parser cannot read (`KEY : value`, a key with a space) shows as a shortfall
 * rather than a silent zero.
 *
 * @param file The env file, read as text.
 * @returns The number of value-setting lines.
 */
export function countEnvAssignments(file: ParsedFile): number {
  return file.source.split(/\r?\n/).filter(setsAValue).length;
}
