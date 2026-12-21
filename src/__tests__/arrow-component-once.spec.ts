/**
 * A component written as `const X = () => <jsx/>` is one component. The tree
 * holds it twice (the `const` declaration and the arrow function it
 * initialises), and both once passed the component check, so every react
 * finding on such a component was reported twice.
 *
 * The `describe` blocks are the card's criteria, by name.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';
import type { Violation } from '../types.js';

/** The same clickable `<div>` in every component, so their findings compare. */
const CLICKABLE_DIV = `  return <div onClick={onToggle}>toggle</div>;`;

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'arrow-component-fixture',
    version: '1.0.0',
    type: 'module',
    dependencies: { react: '^19.0.0' },
  }),
  'src/Arrow.tsx': [
    `export const Arrow = ({ onToggle }: { onToggle: () => void }) => {`,
    CLICKABLE_DIV,
    `};`,
    ``,
  ].join('\n'),
  'src/Plain.tsx': [
    `export function Plain({ onToggle }: { onToggle: () => void }) {`,
    CLICKABLE_DIV,
    `}`,
    ``,
  ].join('\n'),
  // A wrapped arrow is still found, once.
  'src/Wrapped.tsx': [
    `import { memo } from 'react';`,
    ``,
    `export const Wrapped = memo(({ onToggle }: { onToggle: () => void }) => {`,
    CLICKABLE_DIV,
    `});`,
    ``,
  ].join('\n'),
};

type Row = { analyzer: string; rule: string; file: string; line: number; column: number; message: string };
let rows: Row[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-arrow-component-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false }).run();
    rows = Object.entries(result.analyzerResults).flatMap(([analyzer, r]) =>
      (r.violations ?? []).map((v: Violation) => ({
        analyzer,
        rule: v.rule ?? '',
        file: v.file ? v.file.slice(tmp.length + 1) : '',
        line: v.line ?? 0,
        column: v.column ?? 0,
        message: v.message,
      })));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

const reactRows = (file: string) => rows.filter((r) => r.analyzer === 'react' && r.file === file);
const key = (r: Row) => [r.rule, r.line, r.column, r.message].join('|');

describe('arrow component reported once', () => {
  it('each react finding for a const arrow component appears exactly once', () => {
    const found = reactRows('src/Arrow.tsx');
    expect(found.filter((r) => r.rule === 'accessibility')).toHaveLength(1);
    expect(new Set(found.map(key)).size).toBe(found.length);
  });

  it('a memo-wrapped arrow component is found, once', () => {
    const found = reactRows('src/Wrapped.tsx');
    expect(found.filter((r) => r.rule === 'accessibility')).toHaveLength(1);
    expect(new Set(found.map(key)).size).toBe(found.length);
  });
});

describe('function component unchanged', () => {
  it('a function component gets the same react findings as the arrow one, once each', () => {
    const plain = reactRows('src/Plain.tsx').map((r) => `${r.rule}|${r.line}`).sort();
    const arrow = reactRows('src/Arrow.tsx').map((r) => `${r.rule}|${r.line}`).sort();
    expect(plain).toEqual(arrow);
    expect(plain).toContain('accessibility|2');
  });
});
