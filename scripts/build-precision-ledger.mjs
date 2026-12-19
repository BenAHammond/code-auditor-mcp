#!/usr/bin/env node
/**
 * Generate specs/corpus-precision.json — the public-corpus slice of
 * specs/corpus-baselines.md that the docs site's "How precise is it?" page
 * renders — so the page's numbers come from the ledger, never typed by hand.
 *
 *   node scripts/build-precision-ledger.mjs            write specs/corpus-precision.json
 *   node scripts/build-precision-ledger.mjs --check    exit 1 if it is stale
 *   node scripts/build-precision-ledger.mjs --docs <docs/data/corpus-precision.json>
 *                                                      also write the docs copy
 *
 * What is taken, from every `## ` section from FIRST_SECTION through
 * LAST_SECTION (the ledger of published releases and the changes measured
 * between them):
 *   - each markdown table whose first column is `corpus`, keeping only rows
 *     for a public corpus, cells verbatim;
 *   - each cause's bold title (`**A — title**`, `1. **`sha` — title**`), never
 *     its body, which names private corpora and their files.
 * A private corpus name surviving into the output fails the run.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The corpora whose rows the docs page shows: public repositories, named freely. */
export const PUBLIC_CORPORA = ['blitz', 'knex', 'openstatus', 'primer-css'];
/** The private application corpora the ledger also measures; their names must never reach the output. */
export const PRIVATE_CORPUS_NAMES = ['hhra', 'recall-protocol', 'endless-guessing'];
const FIRST_SECTION = 'Release 5.5.0';
const LAST_SECTION = 'Release 5.6.1';
const SOURCE = 'specs/corpus-baselines.md';

/** Split a markdown table row into trimmed cells. */
function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/** Strip a private corpus name from a cause title's parenthetical tallies. */
function redact(text) {
  // Cause titles carry per-corpus tallies like "(recall −19, openstatus −75, hhra −1; −175 total)".
  return text.replace(/\(([^()]*)\)/g, (whole, inner) => {
    if (!/[+−-]\d/.test(inner)) return whole;
    const kept = inner.split(/,\s*/).filter((part) => PUBLIC_CORPORA.some((c) => part.trim().startsWith(c)) || /total/.test(part));
    return kept.length ? `(${kept.join(', ')})` : '';
  }).replace(/\s{2,}/g, ' ').trim();
}

/**
 * Parse the ledger markdown into the public slice.
 * @param {string} markdown - specs/corpus-baselines.md.
 * @returns {object} The precision ledger.
 */
export function buildPrecisionLedger(markdown) {
  const lines = markdown.split('\n');
  const sections = [];
  let section = null;
  let caption = null;
  let inRange = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('## ')) {
      const title = line.slice(3).trim();
      if (title.startsWith(FIRST_SECTION)) inRange = true;
      else if (section && section.title.startsWith(LAST_SECTION)) inRange = false;
      section = null;
      if (!inRange) continue;
      const date = title.match(/(\d{4}-\d{2}-\d{2})\)\s*$/)?.[1] ?? null;
      section = {
        title: title.replace(/\s*\(\d{4}-\d{2}-\d{2}\)\s*$/, '').replace(/,\s*\d{4}-\d{2}-\d{2}\)\s*$/, ')'),
        date,
        kind: /^Release \d/.test(title) ? 'release' : 'change',
        tables: [],
        causes: [],
      };
      sections.push(section);
      caption = null;
      continue;
    }
    if (!section) continue;
    if (line.startsWith('### ')) {
      caption = line.slice(4).trim();
      continue;
    }
    if (line.startsWith('|') && /^corpus$/i.test(cells(line)[0] ?? '') && /^\|\s*-{3}/.test(lines[i + 1] ?? '')) {
      const headers = cells(line);
      const rows = [];
      i += 2;
      for (; i < lines.length && lines[i].startsWith('|'); i++) {
        const row = cells(lines[i]);
        if (PUBLIC_CORPORA.includes(row[0])) rows.push(row);
      }
      i--;
      if (rows.length) section.tables.push({ caption, headers, rows });
      continue;
    }
    if (/^(\*\*[A-Z] — |\d+\.\s+\*\*`)/.test(line)) {
      // A cause title's bold span may wrap onto the following lines.
      let text = line.trim();
      for (let j = i + 1; (text.match(/\*\*/g) ?? []).length < 2 && j < lines.length && lines[j].trim() !== ''; j++) {
        text += ' ' + lines[j].trim();
      }
      const lettered = text.match(/^\*\*([A-Z]) — (.+?)\*\*/);
      const numbered = text.match(/^\d+\.\s+\*\*(`[0-9a-f]{7,}`(?:\s*\+\s*`[0-9a-f]{7,}`)*) — (.+?)\*\*/);
      const cause = lettered ?? numbered;
      if (cause) section.causes.push({ key: cause[1], title: redact(cause[2]) });
    }
  }
  const ledger = { source: SOURCE, publicCorpora: PUBLIC_CORPORA, sections };
  const text = JSON.stringify(ledger).toLowerCase();
  for (const name of PRIVATE_CORPUS_NAMES) {
    if (text.includes(name)) throw new Error(`a private corpus name ("${name}") survived into the precision ledger`);
  }
  return ledger;
}

/** The JSON text written to disk. */
export function serialize(ledger) {
  return JSON.stringify(ledger, null, 2) + '\n';
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const out = path.join(root, 'specs', 'corpus-precision.json');
  const text = serialize(buildPrecisionLedger(readFileSync(path.join(root, SOURCE), 'utf-8')));
  if (process.argv.includes('--check')) {
    const current = readFileSync(out, 'utf-8');
    if (current !== text) {
      console.error('specs/corpus-precision.json is stale: run node scripts/build-precision-ledger.mjs');
      process.exit(1);
    }
    console.log('specs/corpus-precision.json is current.');
  } else {
    writeFileSync(out, text);
    console.log(`wrote ${path.relative(root, out)}`);
    const docsAt = process.argv.indexOf('--docs');
    if (docsAt >= 0 && process.argv[docsAt + 1]) {
      writeFileSync(path.resolve(process.argv[docsAt + 1]), text);
      console.log(`wrote ${process.argv[docsAt + 1]}`);
    }
  }
}
