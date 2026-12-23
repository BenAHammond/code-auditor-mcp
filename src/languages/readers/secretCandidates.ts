/**
 * Spec 68 §3.2 — the per-file `secret-candidates` producer.
 *
 * Projects the credential-position strings a source file holds onto the
 * serializable `SecretCandidate` fact. It re-homes the *extraction* half of
 * `UniversalSecretsAnalyzer` — `inspectNode`'s four cases and the AST-dependent
 * helpers it used (`stringValue`, `directStringChild`, `declaratorName`,
 * `assignmentKey`, `pairKeyAndValue`) — while leaving the *classification*
 * (`isSecretName`, `looksLikeRealSecret`, `isCredentialSelector`) to the rule. The producer only projects what the AST
 * makes reachable: a candidate's name/key/args plus the enclosing node's start
 * position (the legacy analyzer anchored at the enclosing node, not the string).
 *
 * A `call` candidate carries the sibling string-argument *values* (not nodes) so
 * the rule can re-run the selector/secret split `checkCredentialCall` did. The
 * producer emits a call candidate only when the call has ≥2 string arguments
 * (the legacy early-return), but does not apply `isCredentialSelector` — that is
 * the rule's pure decision over the extracted text.
 */

import type { ReaderFile } from '../readerFile.js';
import type { SecretCandidate } from '../../facts/security.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import { walkAST } from '../adapterBridge.js';
import { publishedBindings } from './publishedValues.js';
import { goSecretCandidateFor } from '../go/secretCandidates.js';
import { tsSecretCandidateFor } from '../typescript/secretCandidates.js';

type CandidateReader = (node: ASTNode, adapter: LanguageAdapter, sourceCode: string, filePath: string) => SecretCandidate | null;

/** Each language's candidate reader; a language with none of its own is read as TypeScript. */
const CANDIDATE_READERS: Readonly<Record<string, CandidateReader>> = { go: goSecretCandidateFor };

/**
 * One file's credential-position strings as `SecretCandidate[]`.
 *
 * @param file - The parsed file whose credential-position strings are projected.
 * @returns The file's candidate secret strings with their positions.
 */
export function extractSecretCandidates(file: ReaderFile): SecretCandidate[] {
  const out: SecretCandidate[] = [];
  const pick = CANDIDATE_READERS[file.format] ?? tsSecretCandidateFor;
  const published = publishedBindings(file.ast.root, file.format, file.adapter, file.source);
  walkAST(file.ast.root, (node) => {
    const candidate = pick(node, file.adapter, file.source, file.file);
    if (!candidate) return;
    if (candidate.position !== 'call' && published.size > 0
      && node.children?.some((c) => file.adapter.isIdentifier(c) && published.has(c))) {
      candidate.published = true;
    }
    out.push(candidate);
  });
  return out;
}
