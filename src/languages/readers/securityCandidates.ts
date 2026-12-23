/**
 * Security candidates for a file, from the reader of its language: Go has its
 * own; every other code file is read as TypeScript/JavaScript.
 */
import type { ReaderFile } from '../readerFile.js';
import type { SecurityCandidate } from '../../facts/security.js';
import { extractGoSecurityCandidates } from '../go/securityCandidates.js';
import { extractTypeScriptSecurityCandidates } from '../typescript/securityCandidates.js';

/** Languages with their own security-candidate reader; any other is read as TypeScript. */
const SECURITY_READERS: Readonly<Record<string, (file: ReaderFile) => SecurityCandidate[]>> = { go: extractGoSecurityCandidates };

/**
 * The file's security candidates.
 * @param file The parsed file.
 * @returns Its command-injection, dynamic-require and unescaped-HTML candidates.
 */
export function extractSecurityCandidates(file: ReaderFile): SecurityCandidate[] {
  return (SECURITY_READERS[file.format] ?? extractTypeScriptSecurityCandidates)(file);
}
