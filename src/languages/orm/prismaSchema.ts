/**
 * Prisma schema models → the tables they name. Prisma code reaches a model
 * through its client accessor, the model name with a lowercase first letter
 * (`model User` → `prisma.user`), and the database table is the model name
 * unless `@@map("…")` renames it. The accessor is what a query reference
 * carries; the table is what the DDL catalog holds.
 */
import { readFileSync } from 'node:fs';

/** One model: the client accessor that names it and the table it maps to. */
export interface PrismaModelTable {
  /** The client accessor (`user` for `model User`). */
  readonly accessor: string;
  /** The table: the `@@map` name, else the model name. */
  readonly table: string;
}

/** A model block's head: `model Name {`. */
const MODEL_HEAD = /^\s*model\s+([A-Za-z_]\w*)\s*\{/gm;

/** A block-level `@@map("name")` attribute. */
const TABLE_MAP = /@@map\s*\(\s*(?:name\s*:\s*)?["']([^"']+)["']/;

/** The source with `//` comments blanked (Prisma has no block comments). */
function stripComments(source: string): string {
  return source.replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

/**
 * The models a Prisma schema declares, each with its accessor and table.
 * @param source The `.prisma` file's text.
 * @returns One entry per model, in source order.
 */
export function prismaModelTables(source: string): PrismaModelTable[] {
  const text = stripComments(source);
  const out: PrismaModelTable[] = [];
  for (const head of text.matchAll(MODEL_HEAD)) {
    const model = head[1];
    const start = head.index + head[0].length;
    const end = text.indexOf('}', start);
    const body = end === -1 ? text.slice(start) : text.slice(start, end);
    const mapped = TABLE_MAP.exec(body)?.[1];
    out.push({ accessor: model.charAt(0).toLowerCase() + model.slice(1), table: mapped ?? model });
  }
  return out;
}

/**
 * The models of every `.prisma` file in the corpus. An unreadable file
 * contributes nothing; the accessors it would have mapped stay unresolved.
 * @param corpusFiles The corpus files (absolute paths).
 * @returns Each model once (first declaration wins), across the corpus, and
 *   the `.prisma` files read (for file accounting: a schema read is consumed).
 */
export function prismaModelsInCorpus(corpusFiles: readonly string[]): { models: PrismaModelTable[]; readFiles: string[] } {
  const seen = new Map<string, PrismaModelTable>();
  const readFiles: string[] = [];
  for (const file of corpusFiles) {
    if (!file.endsWith('.prisma')) continue;
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    readFiles.push(file);
    for (const m of prismaModelTables(source)) if (!seen.has(m.accessor)) seen.set(m.accessor, m);
  }
  return { models: [...seen.values()], readFiles };
}
