/**
 * TypeScript/JavaScript's idioms: the remedy wording and conventions shared rules ask for
 * through the language registry (phase/languageSupport.ts).
 */

import type { LanguageIdioms } from '../idioms.js';

/** TypeScript and JavaScript idioms. */
export const TYPESCRIPT_IDIOMS: LanguageIdioms = {
  envRead: (variable) => `process.env.${variable}`,
  bundleParameters: ({ name, count }) => `Bundle the ${count} parameters of "${name}" into an options object.`,
  commandInjection: ({ fnName }) =>
    `Unsafe process invocation: ${fnName}() is passed a command built by interpolation/concatenation, so a value can become a shell command. ` +
    'Pass the command as a string literal and arguments as an argv array (execFileSync/spawn), never a shell string.',
  commandInjectionFix: ({ fnName }) =>
    `Replace ${fnName} with an argv-array form (execFileSync/spawn) whose command is a string literal ` +
    'and whose arguments are separate array elements, so no shell interprets them.',
  unescapedHtml: ({ prop, decoded, via }) => decoded
    ? `Unescaped HTML interpolation: ${prop} is a node's decoded text, written into an HTML sink. ` +
      'Reading the text decodes entities (&lt; becomes <), so any escaping done before is undone and the text is parsed as markup. ' +
      'Escape the decoded text again before the sink, or build the result with DOM nodes (textContent, createElement).'
    : `Unescaped HTML interpolation: ${prop} is inserted into an HTML template without an escaping call` +
      (via ? ` (the template is returned to the HTML sink at ${via})` : '') + '. ' +
      'Analysis-controlled strings (file paths, messages, previews) can carry markup — wrap the interpolation in escapeHtml() to prevent stored XSS.',
  processExit: (construct) =>
    `Process exit in library code: \`${construct}\` ends the run from a module that is not a CLI entry, so callers and the test runner see an exit instead of the failure (n/no-process-exit).`,
  deprecationAuthority: 'no-deprecated',
  constructorName: 'constructor',
  methodOwner: { one: 'class', many: 'classes' },
  builtinErrorTypes: ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError'],
  missingDoc: ({ lineCommentAbove, sharedDocOn, emptyDoc }) => emptyDoc
    ? 'Replace that comment with a sentence saying what it is for and what a caller must know to use it: a name, a placeholder or only tags tells a reader nothing.'
    : sharedDocOn
    ? `It sits directly under \`${sharedDocOn}\` with no JSDoc of its own, and editors and doc tools attach the JSDoc above \`${sharedDocOn}\` to \`${sharedDocOn}\` only, so they show nothing for this one. Give it a JSDoc block of its own; if that JSDoc describes the whole group, export the values as one documented object instead.`
    : lineCommentAbove
      ? 'A `//` comment sits directly above it, but editors, hovers and doc tools only show `/** … */`: turn that comment into a JSDoc block.'
      : 'Add a `/** … */` JSDoc block directly above it: a sentence saying what it is for and what a caller must know to use it.',
  docSkeleton: (name) => `/** <what ${name} is for, and what a caller must know to use it>. */`,
  missingTags: ({ parameters, mentioned, returnType, returnInProse }) => {
    if (returnType !== undefined) {
      const result = returnType ? `the ${'`'}${returnType}${'`'} result` : 'the result';
      const value = returnType ? `the ${'`'}${returnType}${'`'} it returns` : 'the value it returns';
      return returnInProse
        ? `Its doc already says what it returns in prose: turn that sentence into an \`@returns …\` tag, so editors show it on ${result}.`
        : `Add \`@returns …\` to its JSDoc block: what ${value} holds, including the empty or failure case.`;
    }
    const tags = (parameters ?? []).map((p) => `\`@param ${p} - …\``).join(', ');
    const fresh = (parameters ?? []).filter((p) => !mentioned?.includes(p));
    const moved = mentioned?.length
      ? ` Its prose already names ${mentioned.map((p) => `\`${p}\``).join(', ')}: if it explains ${mentioned.length === 1 ? 'it' : 'them'} there, move that explanation into the tag rather than writing a second one.`
      : '';
    const what = fresh.length === 0 ? '' : (parameters ?? []).length === 1 ? ': what it is for and any value it must not take' : ': what each is for and any value it must not take';
    return `Add ${tags} to its JSDoc block${what}.${moved}`;
  },
  undeclaredPackage: (name, manifest) => `Undeclared package: \`${name}\` is imported but neither ${manifest ?? 'package.json'} nor any package.json above it declares it, so it is missing from the manifest or does not exist.`,
};
