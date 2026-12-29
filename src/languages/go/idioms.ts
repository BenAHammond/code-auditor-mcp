/**
 * Go's idioms: the remedy wording and conventions shared rules ask for
 * through the language registry (phase/languageSupport.ts).
 */

import type { LanguageIdioms } from '../idioms.js';
import type { CommandInjectionSite } from '../../facts/security.js';

/** Go idioms. */
export const GO_IDIOMS: LanguageIdioms = {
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
  missingDoc: ({ name, block, sharedDocOn, emptyDoc }) => emptyDoc
    ? `Replace that comment with one that opens with its name, \`// ${name} …\`: a sentence saying what it is or does (go doc shows it).`
    : sharedDocOn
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

/** Where a Go command's value stopped being traceable, as a message clause:
 *  `: parameter tool of runTool is passed r.FormValue("tool") at use.go:5`. */
function goUntracedClause(u: NonNullable<CommandInjectionSite['untraced']>): string {
  const param = u.param ? `parameter \`${u.param}\` of ${u.fn}` : `a parameter of ${u.fn}`;
  return u.call
    ? ` (${param} is passed \`${u.call.arg}\` at ${u.call.file}:${u.call.line})`
    : ` (${param} is filled where the audit cannot see the call, such as ${u.fn} passed as a value)`;
}
