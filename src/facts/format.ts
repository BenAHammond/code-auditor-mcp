/**
 * The source formats a file can be read as.
 */

/**
 * The file formats the phase model reads.
 *
 * `'json'` was added in Amendment 1 of the fact-vocabulary pass: a JSON file is
 * a *format* like any other, parsed by a position-preserving JSON adapter, so
 * the `declared-schemas` / `schema-validations` rules go through the same
 * per-file model as every other rule instead of reading `.json` files off disk
 * through a config callback.
 *
 * `'sql'` is the one text-only format: a `.sql` migration file has no grammar
 * and no adapter, so its `ParsedFile` carries no `ast`/`adapter`. It supplies
 * exactly one fact (`ddl-declarations`) whose producer reads `.source`/`.file`
 * only — the whole file *is* DDL, unlike code where DDL is embedded in string/
 * template literals.
 *
 * `'lua'` is a parsed format (tree-sitter-lua). Lua files are indexed by the
 * `function-index` visitor and supply function symbols in `file-symbols` (read by
 * `solid/method-complexity` and `function-length`), the duplication facts
 * (`string-literals`, `code-block`; see `languages/lua/duplication.ts`) and `file-imports`
 * (literal `require`s, whether the chunk exposes anything; read by
 * `unreferenced-module`). Naming the format keeps `formatFor` from defaulting a
 * `.lua` path to `typescript` — which would mark TypeScript present in a
 * pure-Lua tree and let every TypeScript rule read
 * "clean" over code it never saw. A rule that reads Lua adds `'lua'` to its
 * `needs.formats` and a producer keyed `lua`.
 *
 * `'markup'` is the second text-only format: an `.astro`/`.vue`/`.svelte`/
 * `.html` component has no grammar or adapter either (the language registry only
 * resolves TS/JS/Go/CSS/JSON), so its `ParsedFile` likewise carries no
 * `ast`/`adapter`. It supplies the `style-declarations` fact via the same regex
 * extractors the legacy style indexer ran (`extractDeclarations`' markup branch +
 * `extractClassUsage`), so class usage and embedded `<style>` declarations from
 * component files survive the phase-model migration — otherwise `undefined-class`
 * would lose every markup finding.
 */
export type Format = 'typescript' | 'tsx' | 'javascript' | 'go' | 'lua' | 'css' | 'scss' | 'json' | 'sql' | 'markup' | 'env';
