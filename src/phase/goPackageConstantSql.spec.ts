/**
 * A Go query reads a package constant declared in a sibling file as its own
 * SQL text: the file keeps the name as a mark, the package fills it in.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './runner.js';
import { extractGoPackageBindings } from '../languages/go/packageBindings.js';
import { scopeSurfaceByFile } from '../core/scopeSurface.js';
import { extractGoSqlTemplate } from '../languages/provenance/sqlLiteral.js';
import { fillGoPackageNames } from '../languages/go/goSqlSafety.js';

/** The package's constant name -> SQL text table, from its files. */
async function constantSql(files: Record<string, string>): Promise<ReadonlyMap<string, string>> {
  const facts = [];
  for (const [path, content] of Object.entries(files)) {
    facts.push(...extractGoPackageBindings((await parseOne({ path, content }))!));
  }
  const surface = scopeSurfaceByFile(facts).get(Object.keys(files)[0]);
  if (!surface) throw new Error('no package surface for the first file');
  return surface.constantSql;
}

/** The SQL template of the first `db.Query` call in a file. */
async function queryTemplate(content: string): Promise<string | null> {
  const file = (await parseOne({ path: '/p/q.go', content }))!;
  const call = file.adapter.findNodes(file.ast, { type: 'call_expression' })
    .find((n) => file.adapter.getNodeText(n, file.source).startsWith('db.Query'));
  return call ? extractGoSqlTemplate(call, file.adapter) : null;
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('Go package constants in SQL text', () => {
  it('fills a sibling-file constant, following a constant built from another', async () => {
    const table = await constantSql({
      '/p/a.go': 'package p\n\nconst tenant = "org_id = $1"\nconst scope = tenant + " AND live"\n',
    });
    const template = await queryTemplate(
      'package p\n\nfunc f(db DB) { db.Query("SELECT * FROM t WHERE " + scope) }\n',
    );
    expect(template).not.toBeNull();
    expect(fillGoPackageNames(template!, table)).toBe('SELECT * FROM t WHERE org_id = $1 AND live');
  });

  it('a name the package does not declare as a string constant reads as a value', async () => {
    const template = await queryTemplate(
      'package p\n\nfunc f(db DB) { db.Query("SELECT * FROM t WHERE " + other) }\n',
    );
    expect(fillGoPackageNames(template!, new Map())).toBe('SELECT * FROM t WHERE ?');
  });

  it('a same-file name or a local is not left for the package to fill', async () => {
    expect(await queryTemplate(
      'package p\n\nconst scope = "org_id = $1"\n\nfunc f(db DB) { db.Query("SELECT * FROM t WHERE " + scope) }\n',
    )).toBeNull();
    expect(await queryTemplate(
      'package p\n\nfunc f(db DB, scope string) { db.Query("SELECT * FROM t WHERE " + scope) }\n',
    )).toBeNull();
  });

  it('stops on constants that name each other', () => {
    const mark = (name: string) => `\u0000${name}\u0000`;
    const table = new Map([['a', `x ${mark('b')}`], ['b', `y ${mark('a')}`]]);
    expect(fillGoPackageNames(`WHERE ${mark('a')}`, table)).toMatch(/^WHERE x y x y .*\?$/);
  });
});
