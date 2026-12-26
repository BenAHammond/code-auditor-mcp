/**
 * Spec 44 — "partially analyzed" means some layer read the file, not that a
 * file of any kind was opened. A Prisma schema is read (its models map the
 * Prisma client's accessors to tables), so it is partially analyzed; a TOML
 * file is read by nothing, so it stays a plain `no adapter` drop.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A Prisma schema declaring one model. */
const PRISMA = 'model Order {\n  id   String @id\n  name String\n}\n';

/** A module reading that model through the Prisma client. */
const TS = [
  "import { PrismaClient } from '@prisma/client';",
  '',
  'const prisma = new PrismaClient();',
  '',
  '/** Lists every order. */',
  'export async function orders(): Promise<unknown[]> {',
  '  return prisma.order.findMany();',
  '}',
].join('\n');

describe('file accounting for schema and config files', () => {
  it('counts a read Prisma schema as partially analyzed and an unread TOML file as dropped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ca-accounting-'));
    try {
      await mkdir(join(dir, 'prisma'));
      await writeFile(join(dir, 'prisma', 'schema.prisma'), PRISMA);
      await writeFile(join(dir, 'orders.ts'), TS);
      await writeFile(join(dir, 'fly.toml'), 'app = "orders"\n');
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'orders', dependencies: { '@prisma/client': '5' } }));
      const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
      const noAdapter = (result.metadata?.fileAccounting?.reasons?.['no adapter']?.files ?? []) as Array<{ filePath: string; partial?: boolean }>;
      const state = (name: string) => noAdapter.find((f) => f.filePath.endsWith(name));
      expect(state('schema.prisma')?.partial).toBe(true);
      expect(state('fly.toml')).toBeDefined();
      expect(state('fly.toml')?.partial).toBeFalsy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
