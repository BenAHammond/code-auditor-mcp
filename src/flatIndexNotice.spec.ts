import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { notifyFlatDataDirIndex, resetFlatIndexNoticeForTests } from './flatIndexNotice.js';
import { CodeIndexDB } from './codeIndexDB.js';

/**
 * Card upgrading-under-a-data-dir-leaves-the-flat-index-unread-without-notice.
 * Before the search-index fix a projectRoot-less caller under CODE_AUDITOR_DATA_DIR
 * opened a flat <data_dir>/index.db (tasks, ledger). Every caller now resolves the
 * per-project path, so the tool must say — once, on stderr — that the flat file is
 * no longer read, that its tasks/ledger are not carried over, and that it is safe
 * to delete; and must never touch it.
 */
describe('notifyFlatDataDirIndex', () => {
  let dataDir: string;
  let configDir: string;

  beforeEach(() => {
    resetFlatIndexNoticeForTests();
    dataDir = mkdtempSync(join(tmpdir(), 'ca-flat-data-'));
    configDir = mkdtempSync(join(tmpdir(), 'ca-flat-config-'));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  });

  /** One run; `interactive` says whether a person reads its stderr (a terminal). */
  function run(dir: string | undefined = dataDir, interactive = true): string[] {
    const messages: string[] = [];
    notifyFlatDataDirIndex({ dataDir: dir, configDir, notify: (m) => messages.push(m), interactive });
    return messages;
  }

  function sha(p: string): string {
    return createHash('sha256').update(readFileSync(p)).digest('hex');
  }

  describe('Notice once', () => {
    it('names the flat file, says an earlier version wrote it and its tasks/ledger are not carried over', () => {
      const flat = join(dataDir, 'index.db');
      writeFileSync(flat, 'legacy');
      const messages = run();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(flat);
      expect(messages[0]).toContain('earlier code-auditor version wrote');
      expect(messages[0]).toMatch(/Tasks and ledger history .* not carried over/);
      expect(messages[0]).toContain('not keyed by project');
      expect(messages[0]).toContain('safe to delete');
    });

    it('does not repeat on a later run (new process: persisted marker)', () => {
      writeFileSync(join(dataDir, 'index.db'), 'legacy');
      expect(run()).toHaveLength(1);
      resetFlatIndexNoticeForTests(); // simulate a fresh process
      expect(run()).toEqual([]);
    });

    it('a run whose stderr is not a terminal prints the notice without spending it', () => {
      writeFileSync(join(dataDir, 'index.db'), 'legacy');
      expect(run(dataDir, false)).toHaveLength(1);
      expect(existsSync(join(configDir, 'flat-index-notified'))).toBe(false);
      resetFlatIndexNoticeForTests(); // a later process, now at a terminal
      expect(run(dataDir, true)).toHaveLength(1);
      resetFlatIndexNoticeForTests();
      expect(run(dataDir, true)).toEqual([]);
    });

    it('keys the record per data dir: another data dir with a flat file still reports', () => {
      writeFileSync(join(dataDir, 'index.db'), 'legacy');
      expect(run()).toHaveLength(1);
      const other = mkdtempSync(join(tmpdir(), 'ca-flat-data2-'));
      try {
        writeFileSync(join(other, 'index.db'), 'legacy');
        expect(run(other)).toHaveLength(1);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it('fires from CodeIndexDB.getInstance — the one place CLI and MCP open the index — on stderr', () => {
      const flat = join(dataDir, 'index.db');
      writeFileSync(flat, 'legacy');
      const prevData = process.env.CODE_AUDITOR_DATA_DIR;
      const prevXdg = process.env.XDG_CONFIG_HOME;
      process.env.CODE_AUDITOR_DATA_DIR = dataDir;
      process.env.XDG_CONFIG_HOME = configDir;
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        CodeIndexDB.resetInstance();
        CodeIndexDB.getInstance();
        CodeIndexDB.resetInstance();
        CodeIndexDB.getInstance();
        const notices = err.mock.calls.filter((c) => String(c[0]).includes(flat));
        expect(notices).toHaveLength(1);
        expect(log.mock.calls.some((c) => String(c[0]).includes(flat))).toBe(false);
        // The test runner's stderr is not a terminal, so the notice is not spent.
        expect(process.stderr.isTTY === true).toBe(existsSync(join(configDir, 'code-auditor', 'flat-index-notified')));
      } finally {
        err.mockRestore();
        log.mockRestore();
        CodeIndexDB.resetInstance();
        if (prevData === undefined) delete process.env.CODE_AUDITOR_DATA_DIR;
        else process.env.CODE_AUDITOR_DATA_DIR = prevData;
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = prevXdg;
      }
    });
  });

  describe('Never deleted', () => {
    it('leaves the flat file in place, byte- and mtime-identical, after notifying', () => {
      const flat = join(dataDir, 'index.db');
      writeFileSync(flat, 'legacy-bytes');
      const before = { hash: sha(flat), mtime: statSync(flat).mtimeMs };
      expect(run()).toHaveLength(1);
      expect(run()).toEqual([]);
      expect(existsSync(flat)).toBe(true);
      expect(sha(flat)).toBe(before.hash);
      expect(statSync(flat).mtimeMs).toBe(before.mtime);
    });
  });

  describe('No file, no notice', () => {
    it('prints nothing when the data dir has no flat index.db', () => {
      expect(run()).toEqual([]);
      expect(existsSync(join(configDir, 'flat-index-notified'))).toBe(false);
    });

    it('prints nothing when index.db is a directory, not a file', () => {
      mkdirSync(join(dataDir, 'index.db'));
      expect(run()).toEqual([]);
    });

    it('prints nothing when CODE_AUDITOR_DATA_DIR is unset', () => {
      const prev = process.env.CODE_AUDITOR_DATA_DIR;
      delete process.env.CODE_AUDITOR_DATA_DIR;
      try {
        expect(run(undefined)).toEqual([]);
      } finally {
        if (prev !== undefined) process.env.CODE_AUDITOR_DATA_DIR = prev;
      }
    });
  });
});
