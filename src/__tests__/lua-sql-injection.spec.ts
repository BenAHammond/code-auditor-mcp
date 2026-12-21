/**
 * sql-injection-risk reads Lua: SQL assembled with `..` (directly, through a
 * local, or through table.concat over a local table) and passed to
 * `<receiver>:query` / `:execute`.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import type { AstFile } from '../phase/types.js';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit } from '../auditRunner.js';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { isSqlEvidence } from '../languages/sql/sqlAst.js';

const dirs: string[] = [];

/** Fixture lines several cases share. */
const CONCAT_ALIAS = 'local concat = table.concat';
const FIND_FN = 'local function find(db, name)';
const RETURN_FIND = 'return find';
const MODULE_TABLE = 'local M = {}';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** The lines of a one-file Lua project's sql-injection-risk findings. */
async function injectionLines(source: string): Promise<number[]> {
  return (await injectionSites({ 'store.lua': source })).map((s) => s.line);
}

/** The sql-injection-risk findings of a Lua project of several files under src/. */
async function injectionSites(files: Record<string, string>): Promise<{ file: string; line: number; message: string }[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-lua-sqli-'));
  dirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  for (const [name, source] of Object.entries(files)) await writeFile(join(dir, 'src', name), source, 'utf-8');
  const result = await runAudit({ projectRoot: dir, writeToLedger: false });
  const out: { file: string; line: number; message: string }[] = [];
  for (const r of Object.values(result.analyzerResults ?? {})) {
    for (const v of r?.violations ?? []) {
      if (v.rule === 'sql-injection-risk' && v.line !== undefined) out.push({ file: v.file.split('/').pop() ?? v.file, line: v.line, message: v.message });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

describe('sql-injection-risk on Lua', () => {
  it('reports a value concatenated inside a hand-written quote', async () => {
    expect(await injectionLines([
      FIND_FN,
      '  return db:query("SELECT * FROM t WHERE name = \'" .. name .. "\'")',
      'end',
      RETURN_FIND,
      '',
    ].join('\n'))).toEqual([2]);
  });

  it('stays clean when the value is escaped', async () => {
    expect(await injectionLines([
      FIND_FN,
      '  return db:query("SELECT * FROM t WHERE name = " .. db:escape_literal(name))',
      'end',
      RETURN_FIND,
      '',
    ].join('\n'))).toEqual([]);
  });

  it('follows a local and table.concat over appended conditions, reported where the value is quoted (Kong plugins.lua shape)', async () => {
    expect(await injectionLines([
      'local insert = table.insert',
      'local P = {}',
      'function P:select_by_key(key)',
      '  local parts = split(key, ":")',
      '  local qbuild = { "SELECT * FROM plugins WHERE name = \'" .. parts[2] .. "\'" }',
      '  for i, field in ipairs({ "route_id", "service_id" }) do',
      '    insert(qbuild, field .. " = \'" .. parts[i + 2] .. "\'")',
      '  end',
      '  local query = table.concat(qbuild, " AND ")',
      '  return self.connector:query(query)',
      'end',
      'return P',
      '',
    ].join('\n'))).toEqual([5]);
  });

  it('reports a quoted LISTEN channel and keeps the escaped and object-state forms clean', async () => {
    expect(await injectionLines([
      MODULE_TABLE,
      'function M:loop(lconn)',
      '  local channel = "resp_" .. self.worker_id',
      '  lconn:query(\'LISTEN "\' .. channel .. \'";\')',
      '  lconn:query("LISTEN " .. self.db.connector:escape_identifier(channel) .. ";")',
      '  self.connector:query("SELECT " .. self.statements.select.expr .. " FROM plugins")',
      'end',
      'return M',
      '',
    ].join('\n'))).toEqual([4]);
  });

  it('reports an unquoted parameter and ignores a :query that is not SQL', async () => {
    expect(await injectionLines([
      'local function page(db, req, limit)',
      '  local args = req:query("page")',
      '  return db:query("SELECT * FROM t LIMIT " .. limit)',
      'end',
      'return page',
      '',
    ].join('\n'))).toEqual([3]);
  });
});

describe('sql-injection-risk on Lua: concat over an inline table, and string.format', () => {
  it('reports a quoted value in concat { } and keeps an escaped local clean', async () => {
    expect(await injectionLines([
      CONCAT_ALIAS,
      'local function reset(conn, name, schema_name)',
      '  local schema = conn:escape_identifier(schema_name)',
      '  conn:query(concat { "DROP SCHEMA IF EXISTS ", schema, " CASCADE;" })',
      '  conn:query(concat({ "SELECT * FROM t WHERE name = \'", name, "\'" }))',
      'end',
      'return reset',
      '',
    ].join('\n'))).toEqual([5]);
  });

  it('reads %s arguments in place and treats numeric directives as safe', async () => {
    expect(await injectionLines([
      'local fmt = string.format',
      'local function cleanup(conn, table_name, ttl)',
      '  conn:query(fmt("DELETE FROM %s WHERE ttl < %d", table_name, ttl))',
      '  conn:query(fmt("DELETE FROM targets WHERE ttl < %d", ttl))',
      '  conn:query(fmt("SELECT * FROM t WHERE id = \'%s\' -- 100%%", conn:escape_literal(table_name)))',
      'end',
      'return cleanup',
      '',
    ].join('\n'))).toEqual([3]);
  });
});

describe('sql-injection-risk on Lua: reassigned parameters and escaping encoders', () => {
  it('reads a parameter reassigned on every path, and keeps the caller value when one path does not', async () => {
    expect(await injectionLines([
      'local fmt = string.format',
      'local function insert(conn, at, at2)',
      '  if at then',
      '    at = conn:escape_literal(at)',
      '  else',
      '    at = "CURRENT_TIMESTAMP"',
      '  end',
      '  conn:query(fmt("INSERT INTO events (at) VALUES (%s)", at))',
      '  if at2 then',
      '    at2 = conn:escape_literal(at2)',
      '  end',
      '  conn:query(fmt("INSERT INTO events (at) VALUES (%s)", at2))',
      'end',
      'return insert',
      '',
    ].join('\n'))).toEqual([12]);
  });

  it('treats pgmoon encode_array / encode_json as escaping', async () => {
    expect(await injectionLines([
      'local encode_array = require("pgmoon.arrays").encode_array',
      'local function record(conn, name)',
      '  local name_array = encode_array({ name })',
      '  conn:query("INSERT INTO schema_meta (executed) VALUES (" .. name_array .. ")")',
      'end',
      'return record',
      '',
    ].join('\n'))).toEqual([]);
  });
});

describe('sql-injection-risk on Lua: aliased builders, index-filled tables and batches', () => {
  it('reads an aliased string.format and an aliased escape', async () => {
    expect(await injectionLines([
      'local string_format = string.format',
      'local quote = ngx.quote_sql_str',
      'local function find(conn, id)',
      '  conn:query(string_format("SELECT * FROM t WHERE id = \'%s\'", id))',
      '  conn:query(string_format("SELECT * FROM t WHERE id = %s", quote(id)))',
      'end',
      RETURN_FIND,
      '',
    ].join('\n'))).toEqual([4]);
  });

  it('reads an escaped BEGIN…COMMIT batch as clean, and the same batch with a quoted parameter as injected', async () => {
    expect(await injectionLines([
      CONCAT_ALIAS,
      'local function lock(conn, key)',
      '  conn:query(concat { "BEGIN;\\n", "INSERT INTO locks (key) VALUES (", conn:escape_literal(key), ");\\n", "COMMIT;" })',
      '  conn:query(concat { "BEGIN;\\n", "INSERT INTO locks (key) VALUES (\'", key, "\');\\n", "COMMIT;" })',
      'end',
      'return lock',
      '',
    ].join('\n'))).toEqual([4]);
  });

  it('reads a table filled by index assignment, and keeps escaped parameters untainted', async () => {
    expect(await injectionLines([
      CONCAT_ALIAS,
      'local function update(conn, v, w)',
      '  local buf = { "BEGIN" }',
      '  buf[#buf + 1] = "UPDATE t SET w = " .. conn:escape_literal(w)',
      '  buf[#buf + 1] = "UPDATE t SET v = \'" .. v .. "\'"',
      '  conn:query(concat(buf, ";\\n"))',
      'end',
      'return update',
      '',
    ].join('\n'))).toEqual([5]);
  });
});

describe('sql-injection-risk on Lua: whole statements handed in', () => {
  it('does not report a parameter that is a whole statement wrapped in BEGIN…COMMIT', async () => {
    expect(await injectionLines([
      CONCAT_ALIAS,
      MODULE_TABLE,
      'function M:run_up_migration(name, up_sql)',
      '  local sql = up_sql',
      '  if sql:sub(-1) ~= ";" then',
      '    sql = sql .. ";"',
      '  end',
      '  local sql = concat { "BEGIN;\\n", sql, "\\n", "COMMIT;\\n" }',
      '  return self:query(sql)',
      'end',
      'return M',
      '',
    ].join('\n'))).toEqual([]);
  });
});

describe('sql-injection-risk on Lua: SQL handed to a wrapper', () => {
  it('reports the caller that builds the SQL for a local wrapper, naming the wrapper, and keeps the escaped caller clean', async () => {
    const sites = await injectionSites({
      'store.lua': [
        'local function run(db, sql)',
        '  return db:query(sql)',
        'end',
        FIND_FN,
        '  return run(db, "SELECT * FROM t WHERE name = \'" .. name .. "\'")',
        'end',
        'local function find_safe(db, name)',
        '  return run(db, "SELECT * FROM t WHERE name = " .. db:escape_literal(name))',
        'end',
        'return { find = find, find_safe = find_safe }',
        '',
      ].join('\n'),
    });
    expect(sites.map((s) => s.line)).toEqual([5]);
    expect(sites[0].message).toContain('in run');
  });

  it('joins a method wrapper defined in another file to its callers', async () => {
    const sites = await injectionSites({
      'connector.lua': [
        'local C = {}',
        'function C:iterate(sql)',
        '  return self.conn:query(sql)',
        'end',
        'return C',
        '',
      ].join('\n'),
      'migration.lua': [
        'local function up(connector, table_name)',
        '  for row in connector:iterate("SELECT id FROM routes WHERE name = \'" .. table_name .. "\'") do end',
        '  for row in connector:iterate("SELECT id FROM routes") do end',
        'end',
        'return up',
        '',
      ].join('\n'),
    });
    expect(sites.map((s) => `${s.file}:${s.line}`)).toEqual(['migration.lua:2']);
  });
});

describe('lua-sql-calls stays linear in the number of calls', () => {
  it('reads a file of 4,000 calls without judging each one against the whole file', async () => {
    const { extractLuaSqlCalls } = await import('../languages/lua/sqlCalls.js');
    const { LanguageRegistry } = await import('../languages/index.js');
    const lines = ['local log = print', 'local function f(conn, a)'];
    for (let i = 0; i < 4000; i++) lines.push(`  log("step", a, ${i})`);
    lines.push('  return conn:query("SELECT * FROM t WHERE id = \'" .. a .. "\'")', 'end', 'return f', '');
    const source = lines.join('\n');
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('big.lua');
    if (!adapter) throw new Error('no Lua adapter registered');
    const ast = await adapter.parse('big.lua', source);
    const file: AstFile = { file: 'big.lua', format: 'lua', source, ast, adapter };
    const started = performance.now();
    const facts = extractLuaSqlCalls(file);
    const elapsed = performance.now() - started;
    expect(facts.filter((f) => f.kind === 'query')).toHaveLength(1);
    expect(elapsed).toBeLessThan(1000);
  });
});

describe('LISTEN / UNLISTEN as SQL evidence', () => {
  it('reads the statement, not prose that starts with the word', () => {
    expect(isSqlEvidence('LISTEN "resp_1";', 'postgresql')).toBe(true);
    expect(isSqlEvidence('UNLISTEN *', 'postgresql')).toBe(true);
    expect(isSqlEvidence('Listen on port 3000', 'postgresql')).toBe(false);
    expect(isSqlEvidence('listen', 'postgresql')).toBe(false);
  });
});

describe('sql-injection-risk on a Lua driver handle whose SQL cannot be read', () => {
  /** A one-file project's audit: its sql-injection-risk lines and unproven-site counts. */
  async function audit(source: string) {
    const dir = await mkdtemp(join(tmpdir(), 'ca-lua-unread-'));
    dirs.push(dir);
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'store.lua'), source, 'utf-8');
    const result = await runAudit({ projectRoot: dir, writeToLedger: false });
    const lines = Object.values(result.analyzerResults ?? {}).flatMap((r) => r?.violations ?? [])
      .filter((v) => v.rule === 'sql-injection-risk').map((v) => v.line);
    return { lines, unproven: result.summary?.unprovenSitesByRule?.['sql-injection-risk'] };
  }
  const HEAD = ["local pgmoon = require('pgmoon')", "local queries = require('app.queries')", MODULE_TABLE];

  it('counts a pgmoon handle running unreadable SQL as an unproven site, not a finding', async () => {
    const r = await audit([...HEAD,
      'function M.cleanup(cfg)',
      '  local pg = pgmoon.new(cfg)',
      '  return pg:query(queries.cleanup())',
      'end',
      'return M', ''].join('\n'));
    expect(r.lines).toEqual([]);
    expect(r.unproven).toMatchObject({ count: 1, causes: { 'unread-sql': 1 } });
  });

  it('does not count a :query on a receiver no driver built', async () => {
    const r = await audit([...HEAD,
      'function M.cached(ns)',
      '  local c = cache_for(ns)',
      '  return c:query(queries.cleanup())',
      'end',
      'return M', ''].join('\n'));
    expect(r.lines).toEqual([]);
    expect(r.unproven).toBeUndefined();
  });

  it('still judges readable SQL on the driver handle', async () => {
    const r = await audit([...HEAD,
      'function M.find(cfg, name)',
      '  local pg = pgmoon.new(cfg)',
      '  return pg:query("SELECT * FROM users WHERE name = \'" .. name .. "\'")',
      'end',
      'return M', ''].join('\n'));
    expect(r.lines).toEqual([6]);
    expect(r.unproven).toBeUndefined();
  });
});
