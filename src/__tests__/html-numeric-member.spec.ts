/**
 * unescaped-html-interpolation skips `${obj.prop}` when the file declares
 * obj's type with prop as number/boolean/bigint: such a value cannot carry
 * markup. A type the file does not declare stays reported.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit } from '../auditRunner.js';
import { initializeLanguages, initParsers } from '../languages/index.js';

const dirs: string[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** The reported symbols of a one-file project's unescaped-html findings. */
async function reported(source: string): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-html-numeric-'));
  dirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'view.ts'), source, 'utf-8');
  const result: any = await runAudit({ projectRoot: dir, writeToLedger: false });
  const out: string[] = [];
  for (const r of Object.values<any>(result.analyzerResults ?? {})) {
    for (const v of r?.violations ?? []) {
      if ((v.rule ?? v.ruleId) === 'unescaped-html-interpolation') out.push(String(v.message).match(/interpolation: (\w+)/)?.[1] ?? '?');
    }
  }
  return out.sort();
}

describe('unescaped-html-interpolation and declared non-markup members', () => {
  it('skips a number member of a declared interface and reports its string member', async () => {
    expect(await reported([
      'interface Stat { count: number; label: string }',
      'export const show = (el: HTMLElement, item: Stat) => {',
      '  el.innerHTML = `${item.count} on ${item.label}`;',
      '};',
      '',
    ].join('\n'))).toEqual(['label']);
  });

  it('skips nullable numbers and booleans, from a type alias and an inline type', async () => {
    expect(await reported([
      'type Row = { total: number | null; open: boolean };',
      'export function a(el: HTMLElement, r: Row) { el.innerHTML = `<b>${r.total}</b><i>${r.open}</i>`; }',
      'export function b(el: HTMLElement, p: { n: bigint; s: string }) { el.innerHTML = `<b>${p.n}</b>${p.s}`; }',
      '',
    ].join('\n'))).toEqual(['s']);
  });

  it('still reports a member of a type the file does not declare', async () => {
    expect(await reported([
      "import type { Imported } from './types';",
      'export const show = (el: HTMLElement, item: Imported) => { el.innerHTML = `${item.count}`; };',
      '',
    ].join('\n'))).toEqual(['count']);
  });
});
