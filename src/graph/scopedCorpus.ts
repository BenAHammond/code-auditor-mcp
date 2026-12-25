/**
 * The import-classifier corpus of a scoped run, corrected against the files
 * themselves. A scoped run cannot walk the tree (Spec 68), so its corpus is
 * the in-scope files plus what the index last saw; files added since that sync
 * are missing and files deleted since are still there. Only the imports of
 * in-scope files are classified, so only the paths those imports could resolve
 * to need checking: each is probed, added when it exists, dropped when not.
 */
import { LanguageRegistry } from '../languages/LanguageRegistry.js';

/** How the corrected corpus reads the tree: the run's source layer. */
export interface CorpusProbe {
  /** The file's text, or null when it cannot be read. */
  read(file: string): Promise<string | null>;
  /** Whether a file exists. */
  exists(file: string): Promise<boolean>;
}

/**
 * Correct a scoped run's corpus for the paths its in-scope files' relative
 * imports could resolve to.
 * @param files The in-scope files.
 * @param indexed What the index holds (source files and resolved import targets).
 * @param probe The source layer.
 * @returns The corpus, sorted.
 */
export async function scopedImportCorpus(
  files: readonly string[],
  indexed: Iterable<string>,
  probe: CorpusProbe,
): Promise<string[]> {
  const corpus = new Set<string>([...indexed, ...files]);
  const candidates = new Set<string>();
  for (const file of files) {
    const text = await probe.read(file);
    if (text === null) continue;
    const modules = LanguageRegistry.getInstance().getAdapterForFile(file)?.moduleSystem;
    for (const c of modules?.relativeImportCandidates(text, file) ?? []) candidates.add(c);
  }
  const inScope = new Set(files);
  await Promise.all([...candidates].map(async (c) => {
    if (inScope.has(c)) return;
    if (await probe.exists(c)) corpus.add(c);
    else corpus.delete(c);
  }));
  return [...corpus].sort();
}
