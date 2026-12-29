/**
 * Symbol documentation, judged over plain facts: whether functions, types,
 * methods and exported values carry a substantive doc comment, whether a
 * comment's tags document every parameter and the return value, and whether a
 * comment opens the way the language's convention asks (`opensWithName`).
 *
 * Pure functions over `src/facts/` data; no language names, no syntax (see
 * specs/layered-facts.md). Each language's reader decides what its facts say
 * (a Go type's noun is `type`, a TypeScript class symbol is a `Class`); this
 * module only applies the rules.
 */

import { pathBelow } from './paths.js';
import type { FileSymbols, FileFunctionSymbol, FileClassSymbol, FileInterfaceSymbol } from '../facts/symbols.js';
import type { DeclarationDocFact, ExportedValueFact, MisformedDoc } from '../facts/documentation.js';

/** The documentation settings a judgment reads. */
export interface DocumentationConfig {
  requireFunctionDocs: boolean;
  requireClassDocs: boolean;
  scope: 'public' | 'all';
  docsMinLines: number;
  exemptPatterns: readonly string[];
  /** The project root; exempt patterns match the path below it. */
  projectRoot?: string;
}

/** The tags a substantive doc comment lacks. */
export interface MissingTags {
  /** Parameters with no tag, in declaration order. */
  readonly parameters?: readonly string[];
  /** Of those, the ones the doc's prose already mentions by name. */
  readonly mentioned?: readonly string[];
  /** The annotated return type when the return has no tag (empty when it returns a value it does not annotate). */
  readonly returnType?: string;
  /** The doc's prose already has a sentence saying what it returns. */
  readonly returnInProse?: boolean;
}

/** One documentation problem, located at a symbol. */
export interface DocIssue {
  readonly message: string;
  readonly file: string;
  readonly line: number;
  readonly column: number | undefined;
  readonly symbol: string;
  /** Set when no doc comment says anything: the declared name a new comment
   *  would open with, whether a plain line comment already sits above it, and
   *  the comment that is there but says nothing (`emptyDoc`). The rule appends
   *  the language's instruction from these. */
  readonly missing?: { readonly name: string; readonly lineCommentAbove: boolean; readonly block?: string; readonly sharedDocOn?: string; readonly emptyDoc?: string };
  /** The tags a doc comment lacks, for the language's tag remedy. */
  readonly missingTags?: MissingTags;
  /** Set when a doc comment exists but does not open with the declared name:
   *  what it opens with, for the language's remedy. */
  readonly misformed?: MisformedDoc;
}

/**
 * The `missing` part of an issue for a symbol whose doc comment says nothing.
 *
 * @param name - The declared name.
 * @param lineCommentAbove - Whether a plain line comment sits directly above it.
 * @param block - The keyword of the grouped declaration it sits in (`const`), when it does.
 * @param sharedDocOn - The earlier value of its run whose comment doc tools attach to that value only.
 * @param doc - The doc comment that is there, when one is.
 * @returns The part to attach.
 */
function missing(name: string, lineCommentAbove: boolean | undefined, block?: string, sharedDocOn?: string, doc?: string | null): DocIssue['missing'] {
  const emptyDoc = shownDoc(doc);
  return {
    name,
    lineCommentAbove: lineCommentAbove === true,
    ...(block ? { block } : {}),
    ...(sharedDocOn ? { sharedDocOn } : {}),
    ...(emptyDoc ? { emptyDoc } : {}),
  };
}

/** A doc comment as one line, cut to 60 characters; undefined for none or a blank one. */
function shownDoc(doc: string | null | undefined): string | undefined {
  const line = (doc ?? '').replace(/\s+/g, ' ').trim();
  if (!line || /^\/\*\*?\s*\*\/$/.test(line)) return undefined;
  return line.length <= 60 ? line : `${line.slice(0, 59)}…`;
}

/**
 * The message for a symbol whose doc comment says nothing.
 *
 * @param subject - The symbol as the message names it (`exported function 'f'`).
 * @param doc - Its doc comment, when it has one.
 * @returns "lacks a documentation comment", or, when a comment is there, that it says nothing.
 */
function lacksDoc(subject: string, doc: string | null | undefined): string {
  const shown = shownDoc(doc);
  if (!shown) return `${subject} lacks a documentation comment`;
  return `${subject} has a doc comment that says nothing (${shown.includes('`') ? `"${shown}"` : `\`${shown}\``})`;
}

/**
 * True when a file's project-relative path matches any exempt pattern
 * (case-insensitive regex). Matching below the root keeps a project's checkout
 * location from deciding what is skipped.
 *
 * @param name - The file path to test.
 * @param patterns - The exempt regex patterns.
 * @param root - The project root, when the path is absolute.
 * @returns True when the path below `root` matches at least one pattern.
 */
export function isExempt(name: string, patterns: readonly string[], root?: string): boolean {
  const relative = pathBelow(root, name);
  return patterns.some((pattern) => new RegExp(pattern, 'i').test(relative));
}

// ── Substance ─────────────────────────────────────────────────────────────────

// A placeholder marker opens a line. `TODO`, `FIXME` and `XXX` in capitals mark one when they stand
// alone (`TODO fix`, `FIXME: …`, `XXX(ann)`), not inside a word (`XXX-large`). `WIP`, `TBD`, `STUB` and
// `PLACEHOLDER` are also ordinary words and acronyms ("WIP builds are skipped …", "Stub (in-memory)
// implementation"), so they — like any marker in any case (`todo:`) — mark one only before a colon,
// optionally after an owner (`todo(ann):`), or alone on the line. `@todo` is JSDoc's placeholder tag.
// A `HACK:` note explains the code as it stands, so it is documentation.
const PLACEHOLDER_TAG = /^(?:TODO|FIXME|XXX)(?=$|[\s:(!])/;
const PLACEHOLDER_WORD = /^(?:todo|fixme|xxx|wip|tbd|stub|placeholder)\s*(?:\([^)]*\)\s*)?(?::|$)/i;
const PLACEHOLDER_JSDOC = /^@todo\b/i;
const isPlaceholderLine = (line: string, name?: string): boolean =>
  // A line opening with the declared name and a space (`// TODO returns an empty Context.` above
  // `func TODO`) is its doc; `stub: fill in` above `stub` is still a placeholder.
  !(name && line.startsWith(name) && /\s/.test(line.charAt(name.length)))
  && (PLACEHOLDER_TAG.test(line) || PLACEHOLDER_WORD.test(line) || PLACEHOLDER_JSDOC.test(line));
/** TSDoc's block `@inheritDoc` (not the inline `{@inheritDoc X}`): the doc is the overridden member's. */
const INHERIT_BLOCK = /(?:^|[\s*])@inheritDoc\b/i;
/** A line that ends a sentence: what follows it starts afresh. */
const ENDS_SENTENCE = /[.?!;]$/;
/** A placeholder's wrapped continuation runs on mid-sentence, so it opens with a lowercase
 *  letter; any other line (a capital, `` `id` ``, a quote, a digit) starts afresh. */
const CONTINUES_SENTENCE = /^\p{Ll}/u;

const DOC_STOP_WORDS = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'and', 'or', 'of', 'to',
  'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were', 'be', 'been', 'by',
  'as', 'at', 'from', 'it', 'its',
]);

/**
 * True when a doc comment contains substantive descriptive prose (not empty,
 * not only placeholder lines, tags and stop words).
 *
 * @param doc - The doc comment text.
 * @param name - The declared name: a line opening with it is no placeholder, whatever the name.
 * @returns Whether the comment says something.
 */
export function isSubstantiveDoc(doc: string, name?: string): boolean {
  if (INHERIT_BLOCK.test(doc)) return true;
  // A placeholder (`TODO: …`) says nothing, and neither does its wrapped continuation: a line it
  // runs on to (one not opening a new sentence) before ending a sentence. The lines after it still may.
  const kept: string[] = [];
  let inPlaceholder = false;
  for (const raw of doc.replace(/\/\*\*?|\*\//g, ' ').split('\n')) {
    const line = raw.replace(/^\s*(\/\/+|\*+)?\s?/, '').trim();
    if (!line || line.startsWith('@') || !CONTINUES_SENTENCE.test(line)) inPlaceholder = false;
    if (line && isPlaceholderLine(line, name)) inPlaceholder = true;
    if (line && !inPlaceholder) kept.push(line);
    if (inPlaceholder && ENDS_SENTENCE.test(line)) inPlaceholder = false;
  }
  const trimmed = kept.join(' ');
  if (!trimmed) return false;
  const prose = trimmed
    .replace(/@\w+\s*(\{[^}]*\})?/g, ' ')
    // Letters of any script: a doc in Cyrillic or Japanese says as much as one in English.
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .toLowerCase();
  return prose.split(/\s+/).some((w) => w.length >= 2 && !DOC_STOP_WORDS.has(w));
}

/** True when `name` is a plain identifier (a valid @param target). */
function isPlainIdentifierName(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

/**
 * The parameter names a doc comment's `@param` tags document. A tag's type is
 * read with balanced braces (`{{ id: string }[]}`), and the optional forms
 * `[name]` and `[name=default]` name `name`.
 *
 * @param doc - The doc comment text.
 * @returns The documented names, lower-cased.
 */
export function documentedParamNames(doc: string): Set<string> {
  const names = new Set<string>();
  const tag = /@param\b/gi;
  for (let m = tag.exec(doc); m; m = tag.exec(doc)) {
    let i = m.index + m[0].length;
    while (/\s/.test(doc[i] ?? '')) i++;
    if (doc[i] === '{') {
      for (let depth = 0; i < doc.length; i++) {
        if (doc[i] === '{') depth++;
        else if (doc[i] === '}' && --depth === 0) { i++; break; }
      }
      while (/\s/.test(doc[i] ?? '')) i++;
    }
    const name = /^\[?\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(doc.slice(i));
    if (name) names.add(name[1].toLowerCase());
  }
  return names;
}

// ── Comment form (`opensWithName`) ──────────────────────────────────────────────

/** Articles a comment may open with before the name, when the convention allows. */
const LEADING_ARTICLE = /^(?:A|An|The) /;

/** True when a doc comment opens with the declared name (after an optional
 *  article, when the convention allows one). */
function opensWithName(doc: string, name: string, allowArticle: boolean): boolean {
  const text = allowArticle ? doc.replace(LEADING_ARTICLE, '') : doc;
  return text.startsWith(name) && (text.length === name.length || /\s/.test(text[name.length]));
}

/**
 * The exported declarations of one kind whose doc comment exists but does not
 * open the way their language's convention asks (the missing-comment case is
 * judged separately). Declarations with no convention are never judged.
 */
function misformedDocs(
  facts: readonly DeclarationDocFact[],
  kind: DeclarationDocFact['kind'],
  cfg: DocumentationConfig,
): DeclarationDocFact[] {
  return facts.filter((d) => d.kind === kind && d.opensWithName !== undefined && d.exported && d.doc !== null
    && isSubstantiveDoc(d.doc, d.name) && !isExempt(d.file, cfg.exemptPatterns, cfg.projectRoot)
    && !(kind === 'method' && !d.receiverExported)
    && !opensWithName(d.doc, d.name, d.opensWithName === 'name-after-article'));
}

/** The first words of a doc comment, as the reader sees them: up to a little
 *  past the declared name's length, cut at a word boundary. */
function commentOpening(doc: string, name: string): string {
  const firstLine = doc.trimStart().split('\n')[0];
  const cut = firstLine.slice(0, name.length + 16);
  return cut.length < firstLine.length ? `${cut.replace(/\s+\S*$/, '')}…` : cut;
}

/** The "should start with" issue for a misformed declaration comment. */
function misformedIssue(d: DeclarationDocFact, owner?: string): DocIssue {
  const subject = owner ? `${owner}.${d.name}` : d.name;
  return {
    message: `doc comment for exported ${d.noun} '${subject}' does not start with '${d.name} '`,
    file: d.file, line: d.line, column: d.column, symbol: subject,
    misformed: {
      name: d.name,
      opening: commentOpening(d.doc ?? '', d.name),
      allowArticle: d.opensWithName === 'name-after-article',
      ...((d.doc ?? '').split('\n').slice(1).some((l) => opensWithName(l.trim(), d.name, d.opensWithName === 'name-after-article')) ? { nameOnLaterLine: true } : {}),
    },
  };
}

// ── Tags (@param / @returns) ──────────────────────────────────────────────────

/** A function or method eligible for the tag checks: not skipped, at or above
 *  the size floor, and already carrying a substantive doc. */
interface TagItem {
  name: string;
  file: string;
  line: number;
  column?: number;
  parameterNames: string[];
  returnType?: string;
  /** Declares no return type but returns a value. */
  returnsValue?: boolean;
  jsDoc: string;
  /** The `{@inheritDoc X}` target the run has no declaration for. */
  unresolvedInherit?: string;
}

/** `{@inheritDoc I.m}` (TSDoc; `I#m` and a bare `m` are accepted too). */
const INHERIT_DOC = /\{@inheritDoc\s+([^}\s]+)\s*\}/;

/** Every interface member's and class method's doc in the run, keyed `Type.member`. */
function memberDocs(symbols: readonly FileSymbols[]): Map<string, string> {
  const docs = new Map<string, string>();
  for (const s of symbols) {
    if (s.kind === 'interface') {
      for (const [member, doc] of Object.entries((s as FileInterfaceSymbol).memberDocs ?? {})) docs.set(`${s.name}.${member}`, doc);
    } else if (s.kind === 'class') {
      for (const m of (s as FileClassSymbol).methods) if (m.jsDoc) docs.set(`${s.name}.${m.name}`, m.jsDoc);
    }
  }
  return docs;
}

/**
 * A doc that is `{@inheritDoc X}` is judged by X's doc when the run has read
 * X; otherwise it is judged as written, and the finding names X.
 */
function withInheritedDoc(item: TagItem, docs: Map<string, string>): TagItem {
  const target = INHERIT_DOC.exec(item.jsDoc)?.[1];
  if (!target) return item;
  const inherited = docs.get(target.replace('#', '.'));
  return inherited ? { ...item, jsDoc: inherited } : { ...item, unresolvedInherit: target };
}

function tagEligibleItems(symbols: readonly FileSymbols[], cfg: DocumentationConfig): TagItem[] {
  const docs = memberDocs(symbols);
  return ownTagItems(symbols, cfg).map((item) => withInheritedDoc(item, docs));
}

/** The documented functions and methods whose own doc the tag rules judge. */
function ownTagItems(symbols: readonly FileSymbols[], cfg: DocumentationConfig): TagItem[] {
  const out: TagItem[] = [];
  for (const s of symbols) {
    if (isExempt(s.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    if (s.kind === 'function') {
      const f = s as FileFunctionSymbol;
      if (f.isAnonymousOrCallback) continue;
      if (cfg.scope === 'public' && !f.isExported) continue;
      if (f.lineCount < cfg.docsMinLines) continue;
      const doc = f.jsDoc || '';
      if (!isSubstantiveDoc(doc)) continue;
      out.push({ name: f.name, file: f.file, line: f.line, column: f.column, parameterNames: f.parameterNames, returnType: f.returnType, returnsValue: f.returnsValue, jsDoc: doc });
    } else if (s.kind === 'class') {
      const cls = s as FileClassSymbol;
      for (const m of cls.methods) {
        if (cfg.scope === 'public' && (m.isNonPublic || !cls.isExported)) continue;
        if (m.lineCount < cfg.docsMinLines) continue;
        const doc = m.jsDoc || '';
        if (!isSubstantiveDoc(doc)) continue;
        out.push({ name: m.name, file: cls.file, line: m.line, column: m.column, parameterNames: m.parameterNames, returnType: m.returnType, returnsValue: m.returnsValue, jsDoc: doc });
      }
    }
  }
  return out;
}

/** A doc comment's prose: its text before the first tag line. */
function docProse(doc: string): string {
  const tag = /(^|\n)\s*\*?\s*@\w/.exec(doc);
  return tag ? doc.slice(0, tag.index) : doc;
}

/** Whether prose names an identifier unambiguously: in backticks, or as a
 *  word no sentence would hold by chance (camelCase, `_`, `$` or a digit).
 *  A plain-word name (`role`, `items`) in prose is usually just the word. */
function proseNames(prose: string, name: string): boolean {
  const escaped = name.replace(/\$/g, '\\$');
  if (new RegExp('`' + escaped + '`').test(prose)) return true;
  if (!/[A-Z_$0-9]/.test(name.slice(1))) return false;
  return new RegExp(`(^|[^\\w$])${escaped}($|[^\\w$])`).test(prose);
}

/**
 * Functions whose substantive doc comment leaves parameters without a tag.
 *
 * @param symbols - The symbols of every language whose convention uses tags.
 * @param cfg - The documentation settings.
 * @returns One issue per function, naming every untagged parameter (its
 *   findings share one fingerprint, so one finding is the unit to fix).
 */
export function missingParameterDocs(symbols: readonly FileSymbols[], cfg: DocumentationConfig): DocIssue[] {
  const out: DocIssue[] = [];
  for (const item of tagEligibleItems(symbols, cfg)) {
    const documented = documentedParamNames(item.jsDoc);
    const parameters = item.parameterNames.filter((p) => isPlainIdentifierName(p) && !documented.has(p.toLowerCase()));
    if (parameters.length === 0) continue;
    const prose = docProse(item.jsDoc);
    const mentioned = parameters.filter((p) => proseNames(prose, p));
    const listed = parameters.map((p) => `'${p}'`).join(', ');
    out.push({
      message: `Function '${item.name}' missing documentation for ${parameters.length === 1 ? 'parameter' : 'parameters'} ${listed}${unresolvedNote(item)}`,
      file: item.file, line: item.line, column: item.column, symbol: item.name,
      missingTags: { parameters, ...(mentioned.length ? { mentioned } : {}) },
    });
  }
  return out;
}

/** `` (its `{@inheritDoc X}` names nothing the audit read)``, or nothing. */
function unresolvedNote(item: TagItem): string {
  return item.unresolvedInherit
    ? ` (its \`{@inheritDoc ${item.unresolvedInherit}}\` names no declaration the audit read, so the tags are looked for on it)`
    : '';
}

/** Return types that hand the caller no value to document. */
function returnsNoValue(type: string): boolean {
  return /^(void|Promise\s*<\s*void\s*>)$/.test(type.replace(/\s+/g, ' ').trim());
}

/**
 * Functions returning a value whose substantive doc has no `@returns` tag.
 *
 * @param symbols - The symbols of every language whose convention uses tags.
 * @param cfg - The documentation settings.
 * @returns One issue per function.
 */
export function missingReturnDocs(symbols: readonly FileSymbols[], cfg: DocumentationConfig): DocIssue[] {
  return tagEligibleItems(symbols, cfg)
    .filter((item) => (item.returnType ? !returnsNoValue(item.returnType) : item.returnsValue) && !/@returns?\b/i.test(item.jsDoc))
    .map((item) => ({
      message: `Function '${item.name}' missing return value documentation${unresolvedNote(item)}`,
      file: item.file, line: item.line, column: item.column, symbol: item.name,
      missingTags: {
        returnType: (item.returnType ?? '').replace(/\s+/g, ' ').trim(),
        ...(/(^|[.:]\s+|\n\s*\*?\s*|\/\*\*\s*)(Returns|Resolves)\b/.test(docProse(item.jsDoc)) ? { returnInProse: true } : {}),
      },
    }));
}

// ── Functions ────────────────────────────────────────────────────────────────

/**
 * Undocumented free functions, and functions whose comment breaks the
 * language's opening convention.
 *
 * @param symbols - The run's file symbols.
 * @param declarations - The run's declaration docs.
 * @param cfg - The documentation settings.
 * @returns One issue per function.
 */
export function undocumentedFunctions(
  symbols: readonly FileSymbols[],
  declarations: readonly DeclarationDocFact[],
  cfg: DocumentationConfig,
): DocIssue[] {
  // Turned off by requireFunctionDocs: false through the rule's `disabledBy`, which reports it.
  const out: DocIssue[] = [];
  for (const s of symbols) {
    if (s.kind !== 'function') continue;
    const f = s as FileFunctionSymbol;
    // A method declared apart from its type is judged as a method.
    if (f.className) continue;
    if (isExempt(f.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    if (f.isAnonymousOrCallback) continue;
    if (cfg.scope === 'public' && !f.isExported) continue;
    // `docsMinLines` floors non-exported helpers only: an exported function is
    // part of the surface callers import at any length.
    if (!f.isExported && f.lineCount < cfg.docsMinLines) continue;
    if (isSubstantiveDoc(f.jsDoc || '', f.name)) continue;
    out.push({
      message: lacksDoc(`${f.isExported ? 'exported ' : ''}function '${f.name}'`, f.jsDoc),
      file: f.file, line: f.line, column: f.column, symbol: f.name, missing: missing(f.name, f.lineCommentAbove, undefined, undefined, f.jsDoc),
    });
  }
  for (const d of misformedDocs(declarations, 'function', cfg)) out.push(misformedIssue(d));
  return out;
}

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * Undocumented classes (from symbols) and types (from declaration docs), and
 * type comments that break the language's opening convention.
 *
 * @param symbols - The class symbols of languages judged by symbol.
 * @param declarations - The declaration docs of languages judged by declaration.
 * @param cfg - The documentation settings.
 * @returns One issue per type.
 */
export function undocumentedTypes(
  symbols: readonly FileSymbols[],
  declarations: readonly DeclarationDocFact[],
  cfg: DocumentationConfig,
): DocIssue[] {
  // Turned off by requireClassDocs: false through the rule's `disabledBy`, which reports it.
  const out: DocIssue[] = [];
  for (const s of symbols) {
    if (s.kind !== 'class') continue;
    const cls = s as FileClassSymbol;
    if (isExempt(cls.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    if (cfg.scope === 'public' && !cls.isExported) continue;
    if (isSubstantiveDoc(cls.jsDoc || '', cls.name)) continue;
    out.push({
      message: lacksDoc(`Class '${cls.name}'`, cls.jsDoc),
      file: cls.file, line: cls.line, column: cls.column, symbol: cls.name, missing: missing(cls.name, cls.lineCommentAbove, undefined, undefined, cls.jsDoc),
    });
  }
  for (const d of declarations) {
    if (d.kind !== 'type') continue;
    if (isExempt(d.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    if (cfg.scope === 'public' && !d.exported) continue;
    if (d.doc !== null && isSubstantiveDoc(d.doc, d.name)) continue;
    out.push({
      message: lacksDoc(`${capitalize(d.noun)} '${d.name}'`, d.doc),
      file: d.file, line: d.line, column: d.column, symbol: d.name, missing: missing(d.name, false, undefined, undefined, d.doc),
    });
  }
  for (const d of misformedDocs(declarations, 'type', cfg)) out.push(misformedIssue(d));
  return out;
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

// ── Values ───────────────────────────────────────────────────────────────────

/**
 * Undocumented exported values. A declaration-doc value with neither its own
 * comment nor its block's is reported; in a block of several specs with no
 * comment at all, only the block's first such spec stands in for the block.
 * A block that carries its own comment is not form-checked.
 *
 * @param values - Exported values judged by their own doc.
 * @param declarations - The run's declaration docs.
 * @param cfg - The documentation settings.
 * @returns One issue per value (or block).
 */
export function undocumentedValues(
  values: readonly ExportedValueFact[],
  declarations: readonly DeclarationDocFact[],
  cfg: DocumentationConfig,
): DocIssue[] {
  const out: DocIssue[] = [];
  for (const v of values) {
    if (isExempt(v.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    if (isSubstantiveDoc(v.jsDoc || '', v.name)) continue;
    // The framework that loads the export by name documents what it means.
    if (v.frameworkDefined) continue;
    out.push({
      message: lacksDoc(`exported value '${v.name}'`, v.jsDoc),
      file: v.file, line: v.line, column: v.column, symbol: v.name, missing: missing(v.name, v.lineCommentAbove, undefined, v.sharedDocOn, v.jsDoc),
    });
  }
  const blockKey = (d: DeclarationDocFact): string => `${d.file}\0${d.declLine}`;
  const specsPerBlock = new Map<string, number>();
  for (const d of declarations) {
    if (d.kind === 'value') specsPerBlock.set(blockKey(d), (specsPerBlock.get(blockKey(d)) ?? 0) + 1);
  }
  const reportedBlocks = new Set<string>();
  for (const d of declarations) {
    if (d.kind !== 'value' || !d.exported) continue;
    if (d.doc !== null && isSubstantiveDoc(d.doc, d.name)) continue;
    if (isExempt(d.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    // Several specs on one declaration line form a parenthesized block.
    const block = (specsPerBlock.get(blockKey(d)) ?? 0) > 1 || d.line !== d.declLine;
    if (block) {
      if (reportedBlocks.has(blockKey(d))) continue;
      reportedBlocks.add(blockKey(d));
    }
    out.push({
      message: `${lacksDoc(`exported ${d.noun} '${d.name}'`, d.doc)}${block ? ' (or a comment on its block)' : ''}`,
      file: d.file, line: d.line, column: d.column, symbol: d.name, missing: missing(d.name, false, block ? d.noun : d.sharedDocOn ? d.noun : undefined, d.sharedDocOn, d.doc),
    });
  }
  for (const d of misformedDocs(declarations, 'value', cfg).filter((x) => !x.groupDoc)) out.push(misformedIssue(d));
  return out;
}

/** A well-known interface method: its name and parameter count. */
export interface InterfaceMethodSignature {
  readonly name: string;
  readonly parameters: number;
}

/** Methods a language documents through the interface they implement. */
export interface InterfaceDocumentedMethods {
  readonly alone: readonly InterfaceMethodSignature[];
  readonly together: readonly (readonly InterfaceMethodSignature[])[];
}

/** A class's type key: its name in the scope its methods attach in (its file when none). */
function classTypeKey(cls: FileClassSymbol): string {
  return `${cls.methodScope ?? cls.file}\0${cls.name}`;
}

/** A method's owning type key, matching `classTypeKey` for the same type. */
function ownerTypeKey(f: FileFunctionSymbol): string {
  return `${f.owner?.scope ?? f.file}\0${f.owner?.name ?? f.className ?? ''}`;
}

/** A method's name and parameter count as one key. */
function signatureKey(name: string, parameters: number): string {
  return `${name}/${parameters}`;
}

/**
 * Every method signature (name and parameter count) each type has, across the
 * run: a type's methods may be declared in several files of its scope.
 *
 * @param symbols - The run's file symbols.
 * @returns Method signature keys per type key.
 */
function methodNamesByType(symbols: readonly FileSymbols[]): Map<string, Set<string>> {
  const byType = new Map<string, Set<string>>();
  const add = (key: string, name: string, parameters: number): void => {
    const names = byType.get(key) ?? new Set<string>();
    names.add(signatureKey(name, parameters));
    byType.set(key, names);
  };
  for (const s of symbols) {
    if (s.kind === 'class') for (const m of (s as FileClassSymbol).methods) add(classTypeKey(s as FileClassSymbol), m.name, m.parameterCount);
    else if (s.kind === 'function' && (s as FileFunctionSymbol).owner) add(ownerTypeKey(s as FileFunctionSymbol), s.name, s.parameterCount);
  }
  return byType;
}

// ── Methods ──────────────────────────────────────────────────────────────────

/**
 * Undocumented public methods: on class symbols, and declared apart from their
 * type (whose owner's exportedness the reader supplies), plus method comments
 * that break the language's opening convention.
 *
 * A method the file's language documents through the interface it implements
 * (`interfaceDocumented`) is not reported: one named in the language's `alone`
 * set, or one of a `together` set whose type has every method of the set.
 *
 * @param symbols - The run's file symbols.
 * @param declarations - The run's declaration docs.
 * @param cfg - The documentation settings.
 * @param interfaceDocumented - A file's language's interface-documented method names, when it has any.
 * @returns One issue per method.
 */
export function undocumentedMethods(
  symbols: readonly FileSymbols[],
  declarations: readonly DeclarationDocFact[],
  cfg: DocumentationConfig,
  interfaceDocumented: (file: string) => InterfaceDocumentedMethods | undefined = () => undefined,
): DocIssue[] {
  // Turned off by requireFunctionDocs (not requireClassDocs) through the rule's `disabledBy`.
  const methodsOf = methodNamesByType(symbols);
  const documentedByInterface = (file: string, typeKey: string, name: string, parameters: number): boolean => {
    const sets = interfaceDocumented(file);
    if (!sets) return false;
    const is = (m: InterfaceMethodSignature): boolean => m.name === name && m.parameters === parameters;
    if (sets.alone.some(is)) return true;
    const has = methodsOf.get(typeKey);
    return sets.together.some((set) => set.some(is) && has !== undefined && set.every((m) => has.has(signatureKey(m.name, m.parameters))));
  };
  const out: DocIssue[] = [];
  for (const s of symbols) {
    if (s.kind !== 'class') continue;
    const cls = s as FileClassSymbol;
    if (isExempt(cls.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    if (cfg.scope === 'public' && !cls.isExported) continue;
    // Members of one class sharing a name are an accessor pair (`get value` / `set value`) or
    // overloads: one doc covers them all (as TypeDoc merges them), and one finding reports them.
    const documentedNames = new Set(cls.methods.filter((m) => isSubstantiveDoc(m.jsDoc || '', m.name)).map((m) => m.name));
    const reported = new Set<string>();
    for (const m of cls.methods) {
      if (cfg.scope === 'public' && m.isNonPublic) continue;
      if (documentedNames.has(m.name) || reported.has(m.name)) continue;
      if (documentedByInterface(cls.file, classTypeKey(cls), m.name, m.parameterCount)) continue;
      reported.add(m.name);
      out.push({
        message: lacksDoc(`public method '${cls.name}.${m.name}'`, m.jsDoc),
        file: cls.file, line: m.line, column: m.column, symbol: `${cls.name}.${m.name}`, missing: missing(m.name, false, undefined, undefined, m.jsDoc),
      });
    }
  }
  for (const s of symbols) {
    if (s.kind !== 'function') continue;
    const f = s as FileFunctionSymbol;
    if (!f.className || !f.owner) continue;
    if (isExempt(f.file, cfg.exemptPatterns, cfg.projectRoot)) continue;
    // A method on an unexported type is not public API, wherever the type is declared.
    if (cfg.scope === 'public' && (!f.isExported || !f.owner.exported)) continue;
    if (isSubstantiveDoc(f.jsDoc || '', f.name)) continue;
    if (documentedByInterface(f.file, ownerTypeKey(f), f.name, f.parameterCount)) continue;
    out.push({
      message: lacksDoc(`public method '${f.owner.name}.${f.name}'`, f.jsDoc),
      file: f.file, line: f.line, column: f.column, symbol: `${f.owner.name}.${f.name}`, missing: missing(f.name, f.lineCommentAbove, undefined, undefined, f.jsDoc),
    });
  }
  for (const d of misformedDocs(declarations, 'method', cfg)) out.push(misformedIssue(d, d.receiver));
  return out;
}
