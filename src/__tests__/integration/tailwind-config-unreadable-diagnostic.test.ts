/**
 * Spec 61 R3.4 — a Tailwind config that exists but cannot be read without
 * executing it (here, a factory call) leaves the style facts without its theme.
 * The audit says so once, as a `cannot-fire` diagnostic naming the config,
 * rather than treating the project as having no Tailwind theme.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A component using one utility class, so the style facts are read. */
const TSX = [
  '/** A card. */',
  'export function Card() {',
  '  return <div className="p-4">card</div>;',
  '}',
].join('\n');

/** Each config's `cannot-fire` diagnostics from a full audit. */
async function tailwindGaps(config: string): Promise<Array<{ kind: string; message: string; file?: string }>> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-tw-gap-'));
  try {
    await writeFile(join(dir, 'card.tsx'), TSX);
    await writeFile(join(dir, 'tailwind.config.js'), config);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'tw-gap', devDependencies: { tailwindcss: '3' } }));
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    return ((result.metadata?.diagnostics ?? []) as Array<{ kind: string; message: string; file?: string }>)
      .filter((d) => d.kind === 'cannot-fire' && d.message.includes('Tailwind config'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('a Tailwind config the audit cannot read statically', () => {
  it('is reported once as a cannot-fire diagnostic naming the config', async () => {
    const gaps = await tailwindGaps('module.exports = makeConfig({ theme: { colors: { brand: "#123456" } } });\n');
    expect(gaps).toHaveLength(1);
    expect(gaps[0].message).toContain('could not be read statically');
    expect(gaps[0].file).toMatch(/tailwind\.config\.js$/);
  });

  it('a plain object config raises no such diagnostic', async () => {
    expect(await tailwindGaps('module.exports = { theme: { colors: { brand: "#123456" } } };\n')).toEqual([]);
  });
});
