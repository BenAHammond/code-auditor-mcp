/**
 * A full audit of a small fixture tree, read for the two things the SQL-argument
 * specs pin: the unresolved-query diagnostics (which call's SQL could not be
 * read) and the tables `read-never-written` names (which reads were counted).
 * The tree is written to a fresh temp directory (the in-memory volume under the
 * hermetic test layer) and removed afterwards.
 */
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createAuditRunner } from '../../auditRunner.js';

/** One unresolved-query diagnostic, its file relative to the fixture root. */
export interface UnresolvedSite {
  file: string;
  line: number;
  identifier: string;
}

/** What a lifecycle fixture audit reports. */
export interface LifecycleAudit {
  /** Unresolved-query diagnostics, sorted by file then line. */
  unresolved: UnresolvedSite[];
  /** The distinct tables `read-never-written` names, sorted. */
  readNeverWritten: string[];
}

/**
 * Write `files` under a fresh temp root, run the full audit there, and read the
 * unresolved-query diagnostics and `read-never-written` tables.
 *
 * @param files - Path (relative to the root) to file content.
 * @param prefix - The temp directory's name prefix.
 * @returns The unresolved sites and read-never-written tables.
 */
export async function auditLifecycle(files: Record<string, string>, prefix: string): Promise<LifecycleAudit> {
  const tmp = await mkdtemp(join(tmpdir(), prefix));
  try {
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false }).run();
    const unresolved = (result.metadata.diagnostics ?? [])
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
      .map((d) => ({ file: String(d.file).slice(tmp.length + 1), line: Number(d.line), identifier: String(d.details?.identifier) }))
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    const violations = Object.values(result.analyzerResults).flatMap((r) => r.violations ?? []);
    const readNeverWritten = [
      ...new Set(
        violations
          .filter((v) => /read-never-written/.test(v.rule))
          .map((v) => v.message.match(/Table '([^']+)'/)?.[1] ?? ''),
      ),
    ].sort();
    return { unresolved, readNeverWritten };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
