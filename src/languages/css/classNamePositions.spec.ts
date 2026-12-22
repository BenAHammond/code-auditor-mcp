/**
 * Tailwind declarations read from a className carry the line and column of
 * their own class token, so the same class in two ternary arms is two places,
 * not two copies of the attribute's first line.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { LanguageRegistry } from '../LanguageRegistry.js';
import { extractDeclarations } from './styleDeclarations.js';
import type { TailwindThemeTokens } from '../../facts/styles.js';

const TOKENS: TailwindThemeTokens = { colors: {}, spacing: { '2': '8px' }, fontSize: {}, borderRadius: {} };

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

async function positionsOf(source: string, property: string): Promise<Array<[number, number | undefined]>> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('src/Card.tsx');
  const ast = await adapter.parse('src/Card.tsx', source);
  return extractDeclarations('src/Card.tsx', adapter, source, ast, TOKENS)
    .filter((d) => d.property === property)
    .map((d) => [d.line, d.column]);
}

describe('className declarations — each class token at its own place', () => {
  it('the same class in two ternary arms on different lines is reported at each arm', async () => {
    const source = [
      'export function Card({ a }: { a: boolean }) {',
      '  return (',
      '    <div',
      '      className={',
      '        a',
      '          ? "flex mt-2"',
      '          : "block mt-2"',
      '      }',
      '    />',
      '  );',
      '}',
    ].join('\n');
    expect(await positionsOf(source, 'margin-top')).toEqual([[6, 19], [7, 20]]);
  });

  it('a static className gives each class its own column', async () => {
    const source = 'export const C = () => <div className="flex mt-2" />;';
    expect(await positionsOf(source, 'margin-top')).toEqual([[1, 45]]);
  });
});
