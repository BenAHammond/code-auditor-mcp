/**
 * The README's Languages table lists exactly the file extensions the
 * registered language adapters read (plus `.sql`, read by the SQL reader).
 * A new adapter or extension without a README row fails here.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeLanguages } from '../languages/index.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { SQL_EXTENSIONS } from '../utils/fileDiscovery.js';

const README = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../README.md');

/** Every backticked `.ext` in the README's Languages table's Files column. */
function readmeExtensions(): string[] {
  const text = readFileSync(README, 'utf8');
  const section = text.slice(text.indexOf('## Languages'), text.indexOf('## Configuration'));
  const out = new Set<string>();
  for (const row of section.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Language'))) {
    // A parenthesised note names files read some other way (Lua's `.toc`/`.xml`
    // loader files feed the module graph), not an adapter's extensions.
    const files = (row.split('|')[2] ?? '').replace(/\([^)]*\)/g, '');
    for (const m of files.matchAll(/`(\.[a-z0-9]+)`/g)) out.add(m[1]);
  }
  return [...out].sort();
}

beforeAll(() => {
  initializeLanguages();
});

describe('README Languages table', () => {
  it('lists exactly the extensions the registered adapters and the SQL reader read', () => {
    const registered = new Set<string>(SQL_EXTENSIONS);
    for (const adapter of LanguageRegistry.getInstance().getAllAdapters()) {
      for (const ext of adapter.fileExtensions) registered.add(ext);
    }
    expect(readmeExtensions()).toEqual([...registered].sort());
  });
});
