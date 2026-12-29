/**
 * One-time notice for the legacy flat `<CODE_AUDITOR_DATA_DIR>/index.db`.
 *
 * Before the search-index fix, `resolvePersistedIndexPath` returned a flat
 * `<data_dir>/index.db` for every caller that passed no projectRoot (the MCP
 * tasks tool, the ledger/conventions/hotspots commands, search, …), while
 * `audit` wrote `<data_dir>/projects/<hash>/index.db`. Every caller now resolves
 * the per-project path, so a data-dir user's task queue and ledger history —
 * stored in the flat file — silently stop being read on upgrade.
 *
 * On the first index open under a data dir that still holds the flat file, the
 * tool prints ONE message to stderr: the path, that an earlier version wrote it,
 * that its tasks and ledger are not carried over (the rows carry no project key,
 * so they cannot be split back out per project), and that it is safe to delete.
 * The tool never deletes, opens, or modifies the file. The "once" is recorded in
 * the user config dir keyed by the data dir's hash, and only when stderr is a
 * terminal: a hook or MCP server prints it without spending it — mirroring
 * `legacyIndexNotice.ts`, which does the same for in-repo legacy locations.
 */

import path from 'node:path';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dataDirEnv, getUserConfigRoot, projectHash } from './dataPaths.js';

/** Subdirectory of the user config root holding "already told this data dir" markers. */
const NOTIFIED_DIR = 'flat-index-notified';

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function markerPath(dataDir: string, configDir: string): string {
  return path.join(configDir, NOTIFIED_DIR, projectHash(dataDir));
}

function recordNotified(dataDir: string, configDir: string): void {
  try {
    mkdirSync(path.join(configDir, NOTIFIED_DIR), { recursive: true });
    // `wx` fails if the marker already exists — an idempotent "told" flag.
    writeFileSync(markerPath(dataDir, configDir), '', { flag: 'wx' });
  } catch {
    // A config write failure means a possible repeat next run. Never throw from a notice.
  }
}

/**
 * The notice text for a flat index file under the given data dir.
 *
 * @param flatPath absolute path of the legacy flat index.db
 * @param dataDir absolute data dir it sits in
 * @returns the message shown once per data dir
 */
export function formatFlatIndexMessage(flatPath: string, dataDir: string): string {
  return (
    `An earlier code-auditor version wrote a shared code index at:\n` +
    `  ${flatPath}\n` +
    `It is no longer read: each project's index now lives under ${path.join(dataDir, 'projects')}/<hash>/.\n` +
    `Tasks and ledger history stored in it are not carried over — its rows are not keyed by project, ` +
    `so they cannot be assigned back to one. The file is left untouched and is safe to delete.`
  );
}

/** Process-scoped guard: once per data dir per process (an MCP server reopening the index). */
const notifiedThisProcess = new Set<string>();

/**
 * Test overrides for the flat-index notice: data and config dirs, the message sink, and
 * whether stderr is interactive.
 */
export interface FlatIndexNoticeOptions {
  /** Override the data dir (tests). Defaults to `CODE_AUDITOR_DATA_DIR`. */
  dataDir?: string;
  /** Override the user config dir (tests). */
  configDir?: string;
  /** Override the notification sink (tests). Defaults to `console.error` (stderr — never stdout, which carries MCP JSON-RPC). */
  notify?: (message: string) => void;
  /** Whether a person reads stderr (tests). Defaults to `process.stderr.isTTY`. */
  interactive?: boolean;
}

/**
 * Print the one-time flat-index notice if (and only if) a data dir is set, it
 * still holds a flat `index.db`, and that data dir has not already been told.
 *
 * @param opts test overrides for the data dir, config dir and notification sink
 * @returns the flat index path when present (whether or not notified now), else undefined
 */
export function notifyFlatDataDirIndex(opts: FlatIndexNoticeOptions = {}): string | undefined {
  const raw = opts.dataDir ?? dataDirEnv();
  if (!raw) return undefined;

  const dataDir = path.resolve(raw);
  const flatPath = path.join(dataDir, 'index.db');
  if (!isFile(flatPath)) return undefined;

  const configDir = path.resolve(opts.configDir ?? getUserConfigRoot());
  const key = projectHash(dataDir);
  if (notifiedThisProcess.has(key) || existsSync(markerPath(dataDir, configDir))) {
    return flatPath;
  }

  notifiedThisProcess.add(key);
  (opts.notify ?? ((m: string) => console.error(m)))(formatFlatIndexMessage(flatPath, dataDir));
  // Spend the "once" only where a person reads it: a hook or an MCP server over
  // stdio prints to a stderr nobody sees, and marking it there would silence
  // every later run, including the user's own terminal.
  if (opts.interactive ?? process.stderr.isTTY === true) recordNotified(dataDir, configDir);
  return flatPath;
}

/** Reset the process-scoped guard (tests only). */
export function resetFlatIndexNoticeForTests(): void {
  notifiedThisProcess.clear();
}
