/**
 * How each language spells the remedies findings recommend: reading an
 * environment variable, passing SQL values safely, running a program without
 * a shell, the deprecation checker a reader may already know. Templates only,
 * keyed by language id, so a rule's message names the language's own safe form
 * without the rule naming a language (see specs/layered-facts.md).
 *
 * A member is absent where the concept does not reach the language; a rule
 * that asks for an absent one fails loudly (src/phase/idioms.ts).
 */
import type { CommandInjectionSite } from '../facts/security.js';
import type { MisformedDoc } from '../facts/documentation.js';

/** The unescaped-HTML site a message describes. */
export interface UnescapedHtmlSite {
  readonly prop: string;
  /** The value is a node's decoded text (entities undone). */
  readonly decoded?: boolean;
  /** Where the template is returned to the HTML sink, when not inline. */
  readonly via?: string;
}

/** A method of a well-known interface: its name and how many parameters it takes. */
export interface InterfaceMethod {
  readonly name: string;
  readonly parameters: number;
}

/** What the remedy for missing doc tags needs to know. */
export interface MissingTags {
  readonly parameters?: readonly string[];
  /** Of the parameters, those the doc's prose already mentions. */
  readonly mentioned?: readonly string[];
  readonly returnType?: string;
  /** The prose already has a sentence saying what it returns. */
  readonly returnInProse?: boolean;
}

/** What the remedy for a missing doc comment needs to know. */
export interface MissingDoc {
  readonly name: string;
  /** A plain line comment sits directly above it. */
  readonly lineCommentAbove: boolean;
  /** The keyword of the grouped declaration it sits in (`var`, `const`). */
  readonly block?: string;
  /** The earlier value of its run whose comment doc tools attach to that value only. */
  readonly sharedDocOn?: string;
}

/** One language's remedy wording. */
export interface LanguageIdioms {
  /** An expression reading environment variable `variable`. */
  envRead?(variable: string): string;
  /** The remedy for SQL passed to `runs` with a value spliced into its text. */
  sqlSpliceRemedy?(runs: string): string;
  /** The message for a process call `fnName` given a built command. */
  commandInjection?(site: CommandInjectionSite): string;
  /** The resolution summary for that invocation. */
  commandInjectionFix?(site: CommandInjectionSite): string;
  /** The message for a value written into HTML without escaping. */
  unescapedHtml?(site: UnescapedHtmlSite): string;
  /** The message for `construct` ending the process outside an entry point. */
  processExit?(construct: string): string;
  /** How to cut down a function's parameters: `count` counted ones, after the
   *  `ambient` ones the language passes as scope and keeps separate. */
  bundleParameters?: (fn: { readonly name: string; readonly count: number; readonly ambient: readonly string[] }) => string;
  /** The checker that reports a deprecated call (cited in the message). */
  deprecationAuthority?: string;
  /** The call that aborts where the convention is to return an error. */
  abort?: string;
  /** Why an import of a package the manifest does not declare breaks the build. */
  undeclaredPackage?: (name: string, manifest: string | null) => string;
  /** What to write for declaration `name`, which has no doc comment; whether a
   *  plain line comment already sits above it; the keyword of the grouped
   *  declaration it sits in, when it does. */
  missingDoc?: (missing: MissingDoc) => string;
  /** The remedy for a doc comment that lacks parameter or return tags. */
  missingTags?: (missing: MissingTags) => string;
  /** The doc comment to insert above declaration `name`, with its sentence left to write. */
  docSkeleton?: (name: string) => string;
  /** The remedy for a doc comment that exists but does not open with the declared name. */
  misformedDoc?: (misformed: MisformedDoc) => string;
  /** Methods the language leaves undocumented because the interface they
   *  implement documents them: any method in `alone`, and a method of a
   *  `together` set when its type has every method of that set. A method
   *  matches by name and parameter count (the interface's signature). */
  /** The language's built-in error types: an `instanceof` against one (or a
   *  class extending one) dispatches on an error, not on a domain type. */
  builtinErrorTypes?: readonly string[];
  /** The name a class's constructor method is declared under, which is not an
   *  override of a parent method. Absent where constructors are not methods. */
  constructorName?: string;
  /** What the language calls a declaration that owns methods (`class`,
   *  Go's `type`, a Lua `table`), lower case, singular and plural. */
  methodOwner?: { readonly one: string; readonly many: string };
  interfaceDocumentedMethods?: {
    readonly alone: readonly InterfaceMethod[];
    readonly together: readonly (readonly InterfaceMethod[])[];
  };
}

const TYPESCRIPT: LanguageIdioms = {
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
  missingDoc: ({ lineCommentAbove, sharedDocOn }) => sharedDocOn
    ? `It sits directly under \`${sharedDocOn}\` with no JSDoc of its own, and editors and doc tools attach the JSDoc above \`${sharedDocOn}\` to \`${sharedDocOn}\` only, so they show nothing for this one. Give it a JSDoc block of its own; if that JSDoc describes the whole group, export the values as one documented object instead.`
    : lineCommentAbove
      ? 'A `//` comment sits directly above it, but editors, hovers and doc tools only show `/** … */`: turn that comment into a JSDoc block.'
      : 'Add a `/** … */` JSDoc block directly above it: a sentence saying what it is for and what a caller must know to use it.',
  docSkeleton: (name) => `/** <what ${name} is for, and what a caller must know to use it>. */`,
  missingTags: ({ parameters, mentioned, returnType, returnInProse }) => {
    if (returnType) {
      return returnInProse
        ? `Its doc already says what it returns in prose: turn that sentence into an \`@returns …\` tag, so editors show it on the ${'`'}${returnType}${'`'} result.`
        : `Add \`@returns …\` to its JSDoc block: what the ${'`'}${returnType}${'`'} it returns holds, including the empty or failure case.`;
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

const GO: LanguageIdioms = {
  envRead: (variable) => `os.Getenv("${variable}")`,
  methodOwner: { one: 'type', many: 'types' },
  // The context package: pass a Context explicitly, as the first parameter,
  // never inside a struct.
  bundleParameters: ({ name, count, ambient }) => ambient.length > 0
    ? `Group the ${count} parameters of "${name}" other than ${ambient.join(', ')} into a params struct (\`type ${name}Params struct{…}\`) and keep ${ambient[0]} as the first argument.`
    : `Group the ${count} parameters of "${name}" into a params struct (\`type ${name}Params struct{…}\`).`,
  sqlSpliceRemedy: (runs) =>
    `The SQL passed to ${runs} splices in a value not proven safe (\`+\` or \`fmt.Sprintf\` with \`%s\`). Pass the value as a bind argument through the wrapper (\`$1\` / \`?\` placeholders) instead of building it into the SQL text.`,
  commandInjection: ({ fnName, shell, value, untraced }) => {
    const what = value ? `\`${value}\`` : 'a value';
    const trace = untraced ? goUntracedClause(untraced) : '';
    return shell
      ? `Shell script built from a value: ${fnName}() starts a shell (sh -c) whose script is ${what}${trace}, so text in that value runs as shell commands. ` +
        'Run the program directly with a literal name and pass each argument separately; never hand a shell a built string.'
      : `Program chosen by a value: ${fnName}() runs the program named by ${what}, which is not traced to a literal${trace}. ` +
        'exec.Command starts no shell, so arguments are not reinterpreted; the risk is which program runs. ' +
        'Pass a literal program name, or check the value against a fixed allowlist before the call.';
  },
  commandInjectionFix: ({ fnName, shell, untraced }) => shell
    ? `Replace the sh -c script with ${fnName}(ctx, "<program>", args...): a literal program and separate arguments.`
    : untraced?.call
      ? `Pass a literal program at ${untraced.call.file}:${untraced.call.line}, or check it against an allowlist before ${fnName}.`
      : `Give ${fnName} a literal program name, or check the value against an allowlist before the call.`,
  unescapedHtml: ({ prop }) =>
    `Unescaped HTML interpolation: ${prop} is converted to a trusted html/template type, so the template will not escape it. ` +
    'Pass the plain string and let html/template escape it; convert only constant, known-safe markup.',
  processExit: (construct) =>
    `Process exit outside main: \`${construct}\` ends the program from a function other than main or init, so callers and tests never see the error (deep-exit).`,
  deprecationAuthority: 'SA1019',
  // revive's `exported` rule (rule/exported.go): `commonMethods`, and
  // Len/Less/Swap on a type that implements sort.Interface. revive matches the
  // name alone; the parameter count is added so a domain method that only
  // shares the name (a store's `Read(ctx, id, …)`) is still asked for docs.
  interfaceDocumentedMethods: {
    alone: [
      { name: 'Error', parameters: 0 }, // error
      { name: 'String', parameters: 0 }, // fmt.Stringer
      { name: 'Unwrap', parameters: 0 }, // errors.Unwrap
      { name: 'Read', parameters: 1 }, // io.Reader
      { name: 'Write', parameters: 1 }, // io.Writer
      { name: 'ServeHTTP', parameters: 2 }, // http.Handler
    ],
    together: [[{ name: 'Len', parameters: 0 }, { name: 'Less', parameters: 2 }, { name: 'Swap', parameters: 2 }]],
  },
  missingDoc: ({ name, block, sharedDocOn }) => sharedDocOn
    ? `The comment above \`${sharedDocOn}\` names it, but go doc and linters attach a comment only to the spec directly below it. Give it a comment of its own that opens with its name, \`// ${name} …\`, or move the comment above the \`${block ?? 'var'} (\` line so it documents the whole block.`
    : block
      ? `Add a comment above the \`${block} (\` block saying what the group is, or one directly above it that opens with its name, \`// ${name} …\` (go doc shows either).`
      : `Add a comment directly above it that opens with its name, \`// ${name} …\`: a sentence saying what it is or does (go doc shows it).`,
  docSkeleton: (name) => `// ${name} <is or does …>.`,
  misformedDoc: ({ name, opening, allowArticle, nameOnLaterLine }) => {
    if (nameOnLaterLine) {
      return `It opens with \`${opening}\`, and a later line opens \`// ${name} …\`: with no blank line between them, go doc reads all of it as this declaration's comment. ` +
        `Put a blank line above \`// ${name} …\` (or move the lines before it to what they describe).`;
    }
    const glued = opening.startsWith(name) && opening.length > name.length;
    const why = glued
      ? `It opens with \`${opening}\`: the name runs straight into \`${opening.slice(name.length, name.length + 1)}\`, and go doc and linters (revive \`exported\`) want the name followed by a space, as the subject of a sentence.`
      : `It opens with \`${opening}\`; go doc and linters (revive \`exported\`) want the comment to begin with the name${allowArticle ? ' (after an optional A, An or The)' : ''}, as the subject of a sentence.`;
    return `${why} Rewrite the first line as \`// ${name} …\` saying what it is or does, e.g. \`// ${name} is …\`; keep the rest of the comment.`;
  },
  abort: 'panic()',
  undeclaredPackage: (name) => `Undeclared package: \`${name}\` is not in the standard library, this module, or any \`require\` in its go.mod, so the build cannot fetch it.`,
};

const LUA: LanguageIdioms = {
  methodOwner: { one: 'table', many: 'tables' },
  bundleParameters: ({ name, count }) => `Pass the ${count} parameters of "${name}" as one table of named fields.`,
  sqlSpliceRemedy: (runs) =>
    `The SQL passed to ${runs} concatenates a value with \`..\`. Bind it through the driver's placeholders, or wrap it in the connector's escape (escape_literal for a value, escape_identifier for a name) instead of quoting it by hand.`,
};

/** Each language id's idioms. */
export const LANGUAGE_IDIOMS: Readonly<Record<string, LanguageIdioms>> = {
  typescript: TYPESCRIPT,
  javascript: TYPESCRIPT,
  go: GO,
  lua: LUA,
};

/** Where a Go command's value stopped being traceable, as a message clause:
 *  `: parameter tool of runTool is passed r.FormValue("tool") at use.go:5`. */
function goUntracedClause(u: NonNullable<CommandInjectionSite['untraced']>): string {
  const param = u.param ? `parameter \`${u.param}\` of ${u.fn}` : `a parameter of ${u.fn}`;
  return u.call
    ? ` (${param} is passed \`${u.call.arg}\` at ${u.call.file}:${u.call.line})`
    : ` (${param} is filled where the audit cannot see the call, such as ${u.fn} passed as a value)`;
}
