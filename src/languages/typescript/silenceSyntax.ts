/**
 * TypeScript / JavaScript answers to the silenced-check walk:
 * `@typescript-eslint/ban-ts-comment` (`allow-with-description`,
 * `minimumDescriptionLength: 3`), `eslint-comments/require-description`, and
 * jest/vitest focused, skipped and inverted tests by callee name.
 */
import type { SilenceSyntax } from '../readers/silencedChecks.js';

/** ban-ts-comment's default `minimumDescriptionLength`. */
const MIN_DESCRIPTION = 3;

const TS_DIRECTIVE = /@(ts-ignore|ts-expect-error|ts-nocheck)\b(.*)$/s;
const ESLINT_DIRECTIVE = /^\s*(eslint-disable(?:-next-line|-line)?)\b(.*)$/s;

/** The text of a comment with its delimiters removed. */
function commentBody(text: string): string {
  if (text.startsWith('//')) return text.slice(2);
  if (text.startsWith('/*')) return text.slice(2, text.endsWith('*/') ? -2 : undefined).replace(/^\s*\*/gm, '');
  return text;
}

/** A description after a directive, with a leading `--` or `:` separator stripped. */
function description(rest: string): string {
  return rest.trim().replace(/^(--|:)\s*/, '').trim();
}

const TEST_FUNCTIONS = new Set(['describe', 'it', 'test', 'context', 'suite']);
const FOCUS_ALIASES = new Set(['fit', 'fdescribe', 'ftest']);
const SKIP_ALIASES = new Set(['xit', 'xdescribe', 'xtest', 'xcontext']);

/**
 * Classify a call's callee text as a focused or skipped test.
 * @param callee - The callee as written (`it.only`, `xit`, `describe.skip.each`).
 * @returns The kind, or null for any other call.
 */
export function testFocusKind(callee: string): 'focused-test' | 'skipped-test' | 'inverted-test' | null {
  const parts = callee.replace(/\s+/g, '').split('.');
  if (parts.length === 1) {
    if (FOCUS_ALIASES.has(parts[0])) return 'focused-test';
    if (SKIP_ALIASES.has(parts[0])) return 'skipped-test';
    return null;
  }
  if (!TEST_FUNCTIONS.has(parts[0])) return null;
  if (parts[1] === 'only') return 'focused-test';
  if (parts[1] === 'skip') return 'skipped-test';
  // Vitest `test.fails`: the test passes only while its assertion fails.
  if (parts[1] === 'fails') return 'inverted-test';
  return null;
}

/**
 * Classify one comment as a suppression that lacks what its authority
 * requires, or null when it is not a suppression or carries a reason.
 * @param text - The comment's source text, delimiters included.
 * @returns The construct and what it misses, or null.
 */
function suppression(text: string): { construct: string; missing: string } | null {
  const body = commentBody(text);
  const ts = TS_DIRECTIVE.exec(body);
  if (ts) {
    return description(ts[2]).length >= MIN_DESCRIPTION
      ? null
      : { construct: `@${ts[1]}`, missing: 'it gives no description of why the type error is expected' };
  }
  const es = ESLINT_DIRECTIVE.exec(body);
  if (es) {
    // require-description: the reason follows ` -- `.
    const reason = es[2].includes('--') ? es[2].slice(es[2].indexOf('--') + 2).trim() : '';
    return reason.length > 0 ? null : { construct: es[1], missing: 'it gives no `-- reason` for disabling the rule' };
  }
  return null;
}

/** TypeScript / JavaScript silence syntax, and the reader's default for a language without its own. */
export const TS_SILENCE_SYNTAX: SilenceSyntax = { suppression, testFocusKind };
