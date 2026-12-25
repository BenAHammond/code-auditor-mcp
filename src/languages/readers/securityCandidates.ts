/**
 * Security candidates for a file, from the reader of its language: Go has its
 * own; every other code file is read as TypeScript/JavaScript.
 */
import type { ReaderFile } from '../readerFile.js';
import type { SecurityCandidate } from '../../facts/security.js';
import { vocabularyOf } from '../vocabulary.js';
import type { LanguageAdapter } from '../types.js';


/**
 * The file's security candidates.
 * @param file The parsed file.
 * @returns Its command-injection, dynamic-require and unescaped-HTML candidates.
 */
export function extractSecurityCandidates(file: ReaderFile): SecurityCandidate[] {
  return vocabularyOf(file.adapter, 'securityCandidates')(file);
}
