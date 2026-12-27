/**
 * Joining an HTML sink call in one file to the template the called function
 * exports from another: the cross-file half of `unescaped-html-interpolation`.
 * Pure: the call resolver is passed in.
 */
import type { SecurityCandidate } from '../facts/security.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import { pathBelow } from './paths.js';
import { pushTo } from './collections.js';

/**
 * Templates another file's sink reaches: each `html-sink-call` (a sink-reaching
 * call the sink's file does not define) is resolved through the importing
 * file's imports to the exported function it names, and that function's
 * `html-export-template` substitutions become `unescaped-html` candidates. A
 * substitution of the function's parameter is reported only when this caller's
 * argument is unsafe, so `bold(escapeHtml(text))` stays clean.
 * @param candidates - The run's security candidates.
 * @param resolve - The run's call resolver (a callee name in a caller → the functions it may reach).
 * @param projectRoot - The audited root (`via` paths).
 * @returns The joined candidates, one per template substitution.
 */
export function crossFileHtmlCandidates(
  candidates: readonly SecurityCandidate[],
  resolve: (callee: string, caller: FunctionIndexFact) => readonly FunctionIndexFact[],
  projectRoot: string,
): SecurityCandidate[] {
  const calls = candidates.filter((c): c is Extract<SecurityCandidate, { kind: 'html-sink-call' }> => c.kind === 'html-sink-call');
  if (calls.length === 0) return [];
  const templates = new Map<string, Extract<SecurityCandidate, { kind: 'html-export-template' }>[]>();
  for (const c of candidates) {
    if (c.kind !== 'html-export-template') continue;
    const key = `${c.file}\0${c.fn}`;
    pushTo(templates, key, c);
  }
  if (templates.size === 0) return [];
  const out = new Map<string, SecurityCandidate>();
  for (const call of calls) {
    const caller = { file: call.file, language: call.language } as FunctionIndexFact;
    for (const target of resolve(call.callee, caller)) {
      if (target.file === call.file) continue;
      for (const t of templates.get(`${target.file}\0${target.name}`) ?? []) {
        // A parameter is unsafe only when this caller passes an unsafe argument
        // (a missing argument is undefined, which carries no markup).
        if (t.param !== undefined && call.argSafe[t.param] !== false) continue;
        const key = `${t.file}:${t.line}:${t.column}`;
        if (out.has(key)) continue;
        const via = `${pathBelow(projectRoot, call.file)}:${call.line}`;
        out.set(key, { kind: 'unescaped-html', prop: t.prop, file: t.file, line: t.line, column: t.column, via });
      }
    }
  }
  return [...out.values()];
}
