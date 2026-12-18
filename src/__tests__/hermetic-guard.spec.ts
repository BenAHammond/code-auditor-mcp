/**
 * Tests never reach the real disk, a subprocess, or the network
 * (test/hermetic/setup.ts). That holds only for ES imports, which the setup
 * mocks: a CommonJS `require('fs')` (or child_process/net) in a test bypasses
 * the mocks and reads or writes the real machine. This guard rejects it.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const MODULES = ['fs', 'fs/promises', 'child_process', 'net', 'os'];
const REQUIRE = new RegExp(`(?<![\\w.'"\`])require\\(\\s*['"](?:node:)?(?:${MODULES.join('|').replace('/', '\\/')})['"]\\s*\\)`);

function testFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) testFiles(full, out);
    else if (/\.(spec|test)\.ts$/.test(name)) out.push(full);
  }
  return out;
}

/** Source with string and template literal contents blanked (fixtures quote code). */
function codeOnly(source: string): string {
  return source.replace(/`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, (lit) =>
    /^['"](?:node:)?[\w/]+['"]$/.test(lit) ? lit : lit[0] + ' '.repeat(Math.max(0, lit.length - 2)) + lit[0],
  );
}

describe('hermetic tests', () => {
  it('no test file requires fs, child_process, net or os through CommonJS', () => {
    const offenders: string[] = [];
    for (const file of testFiles(path.join(ROOT, 'src'))) {
      const lines = codeOnly(readFileSync(file, 'utf-8')).split('\n');
      lines.forEach((line, i) => {
        if (REQUIRE.test(line)) offenders.push(`${path.relative(ROOT, file)}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
