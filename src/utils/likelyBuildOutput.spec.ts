import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findLikelyBuildOutput, looksMinified, MIN_BYTES } from './likelyBuildOutput.js';

const MINIFIED = 'var a=function(b){return b*2};'.repeat(400);
const AUTHORED = Array.from({ length: 400 }, (_, i) => `export const value${i} = compute(${i}); // a long-ish trailing comment`).join('\n');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('looksMinified', () => {
  it('a single very long line of code reads as minified', () => {
    expect(looksMinified(MINIFIED)).toBe(true);
  });
  it('hand-written code with long lines does not', () => {
    expect(looksMinified(AUTHORED)).toBe(false);
  });
  it('a short file is never judged', () => {
    expect(looksMinified('x'.repeat(MIN_BYTES - 1))).toBe(false);
  });
});

describe('findLikelyBuildOutput', () => {
  it('names the minified file and only it', async () => {
    const d = mkdtempSync(join(tmpdir(), 'ca-minified-'));
    dirs.push(d);
    writeFileSync(join(d, 'bundle.js'), MINIFIED);
    writeFileSync(join(d, 'app.ts'), AUTHORED);
    writeFileSync(join(d, 'tiny.js'), 'a=1');
    const got = await findLikelyBuildOutput([join(d, 'bundle.js'), join(d, 'app.ts'), join(d, 'tiny.js'), join(d, 'missing.js')]);
    expect(got).toEqual([join(d, 'bundle.js')]);
  });
});
