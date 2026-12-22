/**
 * Plain facts about normalised code blocks and fragments, the input the duplication rules compare.
 */

/**
 * The per-file `code-block` fact — the serializable projection of the two things
 * `UniversalDRYAnalyzer` extracted from an AST: *blocks* (function/class/method/
 * control-flow spans, with the normalized hash and structural skeleton the
 * duplicate rules compare) and *shape fragments* (an object literal's field
 * names or a call chain's method names, which `similar-expression` compares).
 *
 * One fact kind carries both because the three DRY rules share the one walk; the
 * `kind` discriminator is the split the rule reads. The producer computes `hash`
 * and `structuralSkeleton` with the default normalization (comments/whitespace
 * ignored) but applies no threshold and no dedup — `minLineThreshold`,
 * `similarityThreshold`, `minShapeNames`, `excludePatterns`, the check-gates and
 * both dedup passes are the rules', re-applied over this plain data in the
 * legacy order (filter → dedupe → compare).
 */
export type CodeBlockFact = CodeBlockBlock | CodeBlockFragment;

/** A code block: an extractable span, with the duplicate rules' comparison keys. */
export type CodeBlockBlock = {
  kind: 'block';
  file: string;
  nodeType: string;
  start: { line: number; column: number };
  end: { line: number; column: number };
  text: string;
  /** SHA-256 of the normalized text (exact-duplicate grouping key). */
  hash: string;
  /** Token-kind skeleton (identifiers→ID, literals→LIT) for Jaccard similarity. */
  structuralSkeleton: string;
  lineCount: number;
  /** `lua` producer only: the compared body's token count (comments dropped),
   *  the floor the Lua arm of `dry/duplicate` applies instead of a line count. */
  tokenCount?: number;
  /** `lua` producer only: the function's qualified name (`ns.util.isSecret`),
   *  absent for an anonymous function or a control-flow statement. */
  name?: string;
};

/** A shape fragment: an object literal's fields or a call chain's methods. */
export type CodeBlockFragment = {
  kind: 'fragment';
  file: string;
  /** `'object'` for an object literal, `'chain'` for a call chain. */
  fragmentKind: 'object' | 'chain';
  /** Object literals only: the assignment/declaration target (chains leave it undefined). */
  target?: string;
  /** Field names (object) or method names (chain), in source order. A Go
   *  literal of a named type carries `Field=value` pairs instead: its field
   *  list is the type's, so only repeated values are duplication. */
  names: string[];
  /** Go literals of a named type only: the type (`Config`, `pkg.Opts`).
   *  Literals of different types are never compared. */
  literalType?: string;
  /** TypeScript/JavaScript object literals, keyed by field name: each field's
   *  value when it is a plain literal (`1`, `'a'`, `true`, `null`). Literals for
   *  one target share keys by its type, so a shared field holding different
   *  literals (`id: 1` / `id: 2`) is shape, not repeated code. Fields with any
   *  other value are absent; Go maps (free keys) carry none. */
  literalValues?: Record<string, string>;
  /** Chains only: the chain starts at a name the file imports from a package
   *  (`log.Ctx(ctx).Error()…`, `z.string().min()`), so its methods are that
   *  library's API being used, not logic this codebase wrote twice. */
  rootsAtLibrary?: boolean;
  /** Raw source text, used for the fix patch. */
  text: string;
  start: { line: number; column: number };
  end: { line: number; column: number };
};
