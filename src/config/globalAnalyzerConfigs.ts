/**
 * Analyzer configs that belong to no project: one JSON file read by every
 * project's audit beneath that project's own configs. Each threshold a config
 * changes carries its written rationale (Spec 36 R5), stored beside it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveGlobalAnalyzerConfigPath } from '../dataPaths.js';

/** The global configs by analyzer name, and the rationale for each changed threshold key. */
export interface GlobalAnalyzerSettings {
  configs: Record<string, Record<string, unknown>>;
  rationales: Record<string, string>;
}

/**
 * The stored global settings; empty when the file does not exist yet.
 * @returns The configs and rationales.
 */
export function readGlobalAnalyzerSettings(): GlobalAnalyzerSettings {
  const file = resolveGlobalAnalyzerConfigPath();
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { configs: {}, rationales: {} };
    throw err;
  }
  const parsed = JSON.parse(text) as Partial<GlobalAnalyzerSettings> | null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} is not an object of analyzer settings`);
  return { configs: parsed.configs ?? {}, rationales: parsed.rationales ?? {} };
}

/**
 * Replace the stored global settings (written whole, then renamed into place).
 * @param settings - The configs and rationales.
 */
export function writeGlobalAnalyzerSettings(settings: GlobalAnalyzerSettings): void {
  const file = resolveGlobalAnalyzerConfigPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(temp, file);
}
