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
  /** The return's annotated type; empty when it returns a value it does not annotate. */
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
  /** The doc comment that is there but says nothing (a name, a placeholder, only tags), as shown. */
  readonly emptyDoc?: string;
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
  /** The language's built-in error types: an `instanceof` against one (or a
   *  class extending one) dispatches on an error, not on a domain type. */
  builtinErrorTypes?: readonly string[];
  /** The name a class's constructor method is declared under, which is not an
   *  override of a parent method. Absent where constructors are not methods. */
  constructorName?: string;
  /** What the language calls a declaration that owns methods (`class`,
   *  Go's `type`, a Lua `table`), lower case, singular and plural. */
  methodOwner?: { readonly one: string; readonly many: string };
  /** Methods the language leaves undocumented because the interface they
   *  implement documents them: any method in `alone`, and a method of a
   *  `together` set when its type has every method of that set. A method
   *  matches by name and parameter count (the interface's signature). */
  interfaceDocumentedMethods?: {
    readonly alone: readonly InterfaceMethod[];
    readonly together: readonly (readonly InterfaceMethod[])[];
  };
}
