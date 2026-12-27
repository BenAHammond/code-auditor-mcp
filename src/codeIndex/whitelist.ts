/**
 * Whitelist storage — the `whitelist` table an older version wrote. No check
 * reads it (name whitelists were dropped in spec-17); the rows are kept
 * readable so an index upgrade carries them across intact.
 */

import type { SqliteDatabase } from '../sqlite/types.js';
import { SqliteCollectionAdapter } from './sqliteCollection.js';
import { tryParseJson } from './shared.js';
import type { WhitelistEntry, WhitelistType, WhitelistStatus } from '../types/whitelist.js';

/** Read access to the `whitelist` table an older version wrote. */
export class WhitelistIndex {
  private adapter: SqliteCollectionAdapter;

  /**
   * Create the index over the shared SQLite handle.
   *
   * @param db The SQLite database handle.
   */
  constructor(db: SqliteDatabase) {
    this.adapter = new SqliteCollectionAdapter(db, 'whitelist');
  }

  /**
   * List whitelist entries, optionally filtered by type and status.
   *
   * @param type When given, only entries of this whitelist type are returned.
   * @param status When given, only entries in this status are returned.
   * @returns The matching entries, mapped from their stored rows.
   */
  async getWhitelist(type?: WhitelistType, status?: WhitelistStatus): Promise<WhitelistEntry[]> {
    const rows = this.adapter.find({
      ...(type ? { type } : {}),
      ...(status ? { status } : {}),
    });
    return rows.map((r: any) => ({
      name: r.name,
      type: r.type,
      status: r.status,
      category: r.category,
      description: r.description,
      patterns: tryParseJson(r.patterns),
      addedBy: r.added_by ?? r.addedBy,
      addedAt: new Date(r.added_at ?? r.addedAt),
      updatedAt: r.updated_at ? new Date(r.updated_at) : undefined,
      metadata: tryParseJson(r.metadata_json),
    }));
  }
}
