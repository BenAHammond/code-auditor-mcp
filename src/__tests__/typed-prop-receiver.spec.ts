/**
 * Card `a-receiver-typed-by-a-non-db-package-type-counts-as-db-activity`. A
 * component prop destructured from a typed props object (`{ form }: Props`,
 * `form: UseFormReturn<…>` from react-hook-form) is not a database receiver:
 * handing it strings does not put the file in DB context, so its JSX
 * `<Select>` elements are not counted as queries. A parameter typed by a
 * database package's type is still a handle.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';

const FIELDS = ['role', 'status', 'team', 'region', 'plan', 'locale', 'tier', 'owner'];

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'typed-prop-fixture',
    version: '1.0.0',
    type: 'module',
    dependencies: { 'better-sqlite3': '^11.0.0', 'react-hook-form': '^7.0.0', react: '^19.0.0' },
  }),
  'src/UserForm.tsx': [
    `import type { UseFormReturn } from 'react-hook-form';`,
    ``,
    `interface UserFormProps {`,
    `  form: UseFormReturn<Record<string, string>>;`,
    `  title: string;`,
    `}`,
    ``,
    `export function UserForm({ form, title }: UserFormProps) {`,
    `  return (`,
    `    <form>`,
    `      <h2>{title}</h2>`,
    ...FIELDS.map((f) => `      <Select value={form.watch('${f}')} onValueChange={(v) => form.setValue('${f}', v)}>Select ${f}</Select>`),
    `    </form>`,
    `  );`,
    `}`,
    ``,
  ].join('\n'),
  'src/report.ts': [
    `import type { Database } from 'better-sqlite3';`,
    ``,
    `export function report({ db }: { db: Database }): unknown[] {`,
    ...[1, 2, 3, 4, 5, 6].map((i) => `  const r${i} = db.prepare('SELECT * FROM t${i} WHERE id = ${i}').all();`),
    `  return [r1, r2, r3, r4, r5, r6];`,
    `}`,
    ``,
  ].join('\n'),
};

type Row = { rule: string; file: string; line: number; message: string };
let rows: Row[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const dir = await mkdtemp(join(tmpdir(), 'typed-prop-'));
  try {
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await createAuditRunner({ projectRoot: dir, writeToLedger: false } as any).run();
    rows = Object.values(result.analyzerResults ?? {}).flatMap((r: any) =>
      (r.violations ?? []).map((v: any) => ({ rule: v.rule, file: String(v.file).slice(dir.length + 1), line: v.line, message: v.message })),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

describe('type from a non-db package', () => {
  it('a form prop typed UseFormReturn raises no too-many-queries finding', () => {
    expect(rows.filter((r) => r.file === 'src/UserForm.tsx' && r.rule === 'too-many-queries')).toEqual([]);
  });
});

describe('a db-typed receiver still counts', () => {
  it('six prepare(...).all() calls on a destructured Database raise one too-many-queries finding', () => {
    expect(rows.filter((r) => r.file === 'src/report.ts' && r.rule === 'too-many-queries')).toHaveLength(1);
  });
});
