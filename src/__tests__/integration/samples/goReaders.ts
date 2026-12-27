/**
 * Go reader decisions end to end: go/doc's comment attachment (directly above,
 * never across a blank line or after trailing code; directive lines are not
 * text; a spec's own comment, else its group's), package documentation for a
 * library and for a command, and the dynamic-SQL walk over a variable
 * rewritten by a call that takes it; errcheck's `//nolint` and gosec's
 * `#nosec` suppressions; the stdlib error-result table (and its never-fail
 * list); which deferred release a lock pairs with; and judging chained
 * generated accessors in linear time. They replace the declarationDocs,
 * fileHeader, dynamicSqlCycle, goNolint, stdlibErrorResults,
 * goDeferredReleases and goDeclarationResults unit specs; and goconst's counted
 * literal positions and Go module resolution (goconstPositions, goModules); and
 * the adapter's methods, receivers and parameters (GoAdapter), and the receiver
 * arity interface calls resolve by (goReceiver).
 */
import { conventionCorpus } from '../../../analyzers/ruleRegistry.js';
import type { CaseSample, CaseSamples } from './types.js';

let n = 0;
/** A TypeScript file in a directory of its own. */
const ts = (name: string, code: string, more: Partial<CaseSample> = {}): CaseSample => ({ name, path: `gt${n++}/m.ts`, code, ...more });

/** A Go file in a package directory of its own, documented as a package. */
const go = (name: string, body: string, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path: `gr${n++}/p.go`, code: `// Package p is a fixture.\npackage p\n\n${body}`, ...more });

/** A Go file at `path` exactly as written (its package clause included). */
const file = (name: string, path: string, code: string, more: Partial<CaseSample> = {}): CaseSample => ({ name, path, code, ...more });

/** A function running `db.Query(query)` after `body` builds `query`. */
const query = (body: string): string =>
  `import (\n\t"database/sql"\n\t"strings"\n)\n\n// Run runs the query.\nfunc Run(db *sql.DB, col string) error {\n${body}\n\t_, err := db.Query(query)\n\t_ = strings.ToLower\n\treturn err\n}\n`;

/** A stdlib call in the error-result table, with two results. */
const ATOI = 'strconv.Atoi(s)';

/** A function that binds `n, _ := <call>` on a line ending `suffix`, then uses n. */
const discard = (call: string, suffix = '', above = '', imports = '"strconv"'): string =>
  `import ${imports}\n\n// Parse parses s.\nfunc Parse(s string, b []byte) int {\n${above ? `\t${above}\n` : ''}\tn, _ := ${call}${suffix}\n\treturn n\n}\n`;

/** The call statement most bare-drop cases make. */
const REMOVE = 'os.Remove(p)';

/** A function whose body is the call statement `stmt` (imports `imports`). */
const bare = (stmt: string, imports = '"os"'): string =>
  `import ${imports}\n\n// Clean removes p.\nfunc Clean(p string) {\n\t${stmt}\n}\n`;

/** A function decoding r into v with the call statement `stmt` (imports `imports`). */
const decode = (stmt: string, imports = '(\n\t"encoding/json"\n\t"io"\n)'): string =>
  `import ${imports}\n\n// Load reads r into v.\nfunc Load(r io.Reader, v any) {\n\t${stmt}\n}\n`;

/** The constructor-chained decode most method cases make. */
const DECODE = 'json.NewDecoder(r).Decode(v)';

/** A project whose golangci config is `yaml`. */
const golangci = (yaml: string): Partial<CaseSample> => ({ ownProject: true, files: { '.golangci.yml': yaml } });

/** A query built by concatenation on a line ending `suffix`, below `above`. */
const concat = (suffix = '', above = ''): string =>
  `import "database/sql"\n\n// Run runs it.\nfunc Run(db *sql.DB, col string) error {\n${above ? `\t${above}\n` : ''}\tquery := "SELECT id FROM t ORDER BY " + col${suffix}\n\t_, err := db.Query(query)\n\treturn err\n}\n`;

/** A query concatenated inline in the db.Query call, below `above`. */
const inline = (above: string): string =>
  `import "database/sql"\n\n// Run runs it.\nfunc Run(db *sql.DB, col string) error {\n${above ? `\t${above}\n` : ''}\t_, err := db.Query("SELECT id FROM t ORDER BY " + col)\n\treturn err\n}\n`;

/** The Go corpora's module file. */
const GO_MOD = 'module example.com/store\n\ngo 1.22\n';

/** One query per id in a loop that also passes `openai.GPT4` along; `spec` is the go-openai import line. */
const openaiLoop = (spec: string): string => `import (
\t"context"
\t"database/sql"

\t${spec}
)

// Titles loads one title per id.
func Titles(ctx context.Context, db *sql.DB, ids []int) ([]string, error) {
\tout := make([]string, 0, len(ids))
\tfor _, id := range ids {
\t\tvar t string
\t\tif err := db.QueryRowContext(ctx, "SELECT title FROM posts WHERE id = $1", id).Scan(&t); err != nil {
\t\t\treturn nil, err
\t\t}
\t\tout = append(out, label(t, openai.GPT4))
\t}
\treturn out, nil
}

func label(t, m string) string { return t + m }
`;

/** Every getter locks and defers the unlock. */
const LOCK_CORPUS = {
  ...conventionCorpus((n, N) =>
    `package store\n\n// Get${N} reads one ${n}.\nfunc (s *S) Get${N}(k string) int {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\treturn s.m[k]\n}\n`, 'go'),
  's.go': 'package store\n\nimport "sync"\n\n// S is a guarded map.\ntype S struct {\n\tmu sync.Mutex\n\tm  map[string]int\n}\n',
  'go.mod': GO_MOD,
};

/** A getter beside LOCK_CORPUS whose body is `body`. */
const getter = (name: string, body: string, more: Partial<CaseSample> = {}): CaseSample => ({
  name, path: 'widget.go', files: LOCK_CORPUS, ownProject: true,
  code: `package store\n\n// GetWidget reads one widget.\nfunc (s *S) GetWidget(k string) int {\n${body}\n\treturn s.m[k]\n}\n`, ...more,
});

/** `n` message types shaped like generated protobuf accessors, each calling the next's. */
function accessorFile(n: number): string {
  let src = '// Package api is generated.\npackage api\n\n';
  for (let i = 0; i < n; i++) {
    const next = `T${(i + 1) % n}`;
    src += `type T${i} struct { Name string; Child *${next} }\n`;
    src += `func (x *T${i}) GetName() string { if x != nil { return x.Name }; return "" }\n`;
    src += `func (x *T${i}) GetChild() *${next} { if x != nil { return x.Child }; return nil }\n`;
    src += `func (x *T${i}) Label() string { return x.GetChild().GetName() + x.GetName() }\n`;
    src += `func (x *T${i}) Path() string { return x.GetChild().Label() + "/" + x.Label() }\n\n`;
  }
  return src;
}

/** A Go module: main imports pkg/store, whose two files are one package. */
const MODULE = {
  'go.mod': 'module example.com/app\n\ngo 1.22\n',
  'pkg/store/a.go': '// Package store keeps rows.\npackage store\n\n// A reads a.\nfunc A() int { return 1 }\n',
  'pkg/store/b.go': 'package store\n\n// B reads b.\nfunc B() int { return 2 }\n',
  'tools/go.mod': 'module example.com/app/tools\n\ngo 1.22\n',
  'tools/gen/gen.go': '// Package gen generates code.\npackage gen\n\n// Run generates.\nfunc Run() {}\n',
  'tools/main.go': '// Command tools runs the generators.\npackage main\n\nimport "example.com/app/tools/gen"\n\nfunc main() { gen.Run() }\n',
};

/** A program in the MODULE tree whose main imports `imports`. */
const program = (name: string, imports: string, files: Record<string, string> = {}, more: Partial<CaseSample> = {}): CaseSample => ({
  name, path: 'main.go', ownProject: true, files: { ...MODULE, ...files },
  code: `// Command app runs.\npackage main\n\nimport (\n${imports}\n)\n\nfunc main() { fmt.Println(store.A() + store.B()) }\n`, ...more,
});

/** A struct with `n` methods, cycling pointer, value and (on Box[T]) generic receivers. */
function structWith(n: number, generic = false): string {
  const type = generic ? 'Box[T any] struct{ v T }' : 'Store struct{ n int }';
  const recv = (i: number): string => (generic ? (i % 2 ? '(b *Box[T])' : '(b Box[T])') : i % 2 ? '(s *Store)' : '(s Store)');
  const methods = Array.from({ length: n }, (_, i) => `// M${i} is method ${i}.\nfunc ${recv(i)} M${i}() int { return ${i} }\n`);
  return `// ${generic ? 'Box' : 'Store'} is a fixture.\ntype ${type}\n\n${methods.join('\n')}`;
}

/** A loop calling `s.repo.Load(ctx, id)` through a field of interface type Repo, beside `impls`. */
const ifaceLoop = (impls: string): string => `import (
\t"context"
\t"database/sql"
)

// Repo loads rows.
type Repo interface {
\tLoad(ctx context.Context, id string) error
}

${impls}

// Svc serves through its Repo.
type Svc struct{ repo Repo }

// Each loads every id.
func (s *Svc) Each(ctx context.Context, ids []string) {
\tfor _, id := range ids {
\t\t_ = s.repo.Load(ctx, id)
\t}
}
`;

/** A type whose Load (taking `params`, returning `results`) runs a query. */
const querying = (type: string, params: string, results: string, ret: string): string =>
  `// ${type} reads the database.\ntype ${type} struct{ db *sql.DB }\n\n// Load reads one row.\nfunc (s *${type}) Load(${params}) ${results} {\n\t_, err := s.db.QueryContext(context.Background(), "SELECT 1 FROM t WHERE id = ?", 1)\n\t${ret}\n}\n`;

/** Held SQL run on a handle from `pkg` (imported unaliased), built by `open`. */
const driverQuery = (pkg: string, open: string): string =>
  `import (\n\t"context"\n\n\t"${pkg}"\n)\n\n// Run runs it.\nfunc Run(ctx context.Context, url, col string) error {\n\th, _ := ${open}\n\tquery := "SELECT id FROM t ORDER BY " + col\n\t_, err := h.Query(ctx, query)\n\treturn err\n}\n`;

/** SQL spliced with col after a guard admitting only `pattern` (a Go raw string). */
const guarded = (pattern: string): string =>
  `import (\n\t"database/sql"\n\t"errors"\n\t"regexp"\n)\n\nvar colName = regexp.MustCompile(\`${pattern}\`)\n\n// Run runs it.\nfunc Run(db *sql.DB, col string) error {\n\tif !colName.MatchString(col) {\n\t\treturn errors.New("bad column")\n\t}\n\t_, err := db.Query("SELECT id FROM t ORDER BY " + col)\n\treturn err\n}\n`;

/** Patterns that prove a value is identifier text. */
const IDENTIFIER_PATTERNS = ['^[a-z_]+$', '^\\w+$', '^(prod|raw)_orders$', '^[A-Za-z_][A-Za-z0-9_$]*(\\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$', '^[a-z]+(-[a-z]+)*$'];
/** Patterns that admit more than identifier text, with why. */
const LOOSE_PATTERNS: ReadonlyArray<[string, string]> = [
  ['^a|b$', 'a top-level alternation leaves each side unanchored'],
  ['^.+$', 'an unescaped dot matches anything'],
  ['^[^;]+$', 'a negated class admits quotes and spaces'],
  ['^[a-z ]+$', 'a space separates SQL tokens'],
  ['[a-z]+', 'unanchored'],
  ['^(?m)[a-z]+$', 'an inline flag can make the anchors per line'],
  ['^[a-z0-9-]+$', 'a repeated class with - can match --, a SQL comment'],
  ['^[0-z]+$', 'the range 0-z also covers ; and the backslash'],
];

/** Go reader cases by rule ID. */
export const GO_READER_CASES: CaseSamples = {
  'function-documentation': {
    invalid: [
      go('a comment separated by a blank line, or ending the line before, does not document', '// Near is documented.\nfunc Near() {}\n\n// Far is not.\n\nfunc Far() {}\n\nvar x = 1 // trailing\nfunc After() {}\n',
        { count: 2, mentions: ["'Far'", "'After'"] }),
      go('a name glued to a colon is explained as the missing space', '// GapFallback: no account was found.\nfunc GapFallback() {}\n',
        { count: 1, mentions: ['`GapFallback: no account', 'runs straight into `:`', '`// GapFallback is …`'] }),
      go('a comment opening with other words is quoted, with the wanted first line', '// Retired: a typed sign-off.\nfunc GapSignOff() {}\n',
        { count: 1, mentions: ['It opens with `Retired: a typed', '`// GapSignOff …`'] }),
      go('a directive alone is not a doc comment', '//go:generate stringer\nfunc Gen() {}\n', { count: 1, mentions: ["'Gen'"] }),
    ],
    valid: [
      go('a directive line inside a doc comment is dropped, the text kept', '// Lookup finds it.\n//nolint:errcheck\nfunc Lookup() {}\n'),
    ],
  },
  'value-documentation': {
    valid: [
      go('a spec uses its own comment, else its group\'s', '// Limits bound requests.\nconst (\n\t// Max is the ceiling.\n\tMax = 10\n\tMin = 1\n)\n'),
    ],
    invalid: [
      go('a spec in an undocumented group with no comment of its own', 'var (\n\tA = 1\n)\n', { count: 1, mentions: ["'A'"] }),
    ],
  },
  'class-documentation': {
    invalid: [
      go('two comments run together: put a blank line above the name line', '// Optional fields are kept as sent.\n// Evidence is one record.\ntype Evidence struct{}\n',
        { count: 1, mentions: ['a later line opens `// Evidence …`', 'Put a blank line above `// Evidence …`'] }),
      go('a type comment may open with an article', '// Keeps rows.\ntype Store struct{}\n', { count: 1, mentions: ['A, An or The'] }),
      go('interfaces, named types and aliases are each a type to document', 'type S interface{ Get() int }\ntype N int\ntype A = int\n',
        { count: 3, mentions: ["'S'", "'N'", "'A'"] }),
    ],
  },
  'file-documentation': {
    valid: [
      file('a command documented by a comment above package main, whatever its first word', 'cmd/some-tool/main.go', '// Command some-tool prints a plan.\npackage main\n\nfunc main() {}\n'),
      file('a command documented by a multi-line comment', 'cmd/other-tool/main.go', '// Other-tool prints a plan and exits.\n// It never writes.\npackage main\n\nfunc main() {}\n'),
      file('a library documented by // Package name', 'internal/cache/redis.go', '// Package cache keeps hot rows.\npackage cache\n'),
    ],
    invalid: [
      file('an undocumented command is named as a command, with a remedy that is valid Go', 'cmd/bare-tool/main.go', 'package main\n\nfunc main() {}\n', {
        count: 1, mentions: ["Command 'bare-tool' (package main) has no package comment (a comment directly above `package main` saying what the program does, e.g. // Bare-tool …) in any of its files"] }),
      file('a comment separated from package main by a blank line does not document the command', 'cmd/tool/main.go', '// Copyright notice.\n\npackage main\n\nfunc main() {}\n', { count: 1 }),
      file('an undocumented library package', 'internal/store/redis.go', 'package store\n', {
        count: 1, mentions: ["Package 'store' has no package comment (// Package store …) in any of its files"] }),
      file('a library comment that does not begin "Package name" does not document it', 'internal/queue/q.go', '// Queue keeps jobs.\npackage queue\n', { count: 1 }),
    ],
  },
  'loop-query': {
    invalid: [
      // A go-prefixed module path names package `openai`; the file's package
      // names are not LLM clients, so passing `openai.GPT4` does not make the
      // loop an LLM pipeline whether or not the import repeats the name.
      go('an unaliased go-prefixed import is read by its package name, not its path segment',
        openaiLoop('"github.com/sashabaranov/go-openai"'), { count: 1, ownProject: true, files: { 'go.mod': GO_MOD } }),
      go('the same loop with the package name written as the alias',
        openaiLoop('openai "github.com/sashabaranov/go-openai"'), { count: 1, ownProject: true, files: { 'go.mod': GO_MOD } }),
      go('a loop calling an interface method resolves to the type whose Load has the same parameters and results',
        ifaceLoop(querying('Store', 'ctx context.Context, id string', 'error', 'return err')), { count: 1, ownProject: true, files: { 'go.mod': GO_MOD } }),
    ],
    valid: [
      go('a Load taking a different number of parameters cannot implement the interface',
        ifaceLoop(querying('Store', 'id string', 'error', 'return err')), { ownProject: true, files: { 'go.mod': GO_MOD } }),
      go('a Load returning a different number of results cannot implement the interface',
        ifaceLoop(querying('Store', 'ctx context.Context, id string', '(int, error)', 'return 0, err')), { ownProject: true, files: { 'go.mod': GO_MOD } }),
    ],
  },
  'method-documentation': {
    invalid: [
      go('pointer, value and generic-receiver methods are each methods to document',
        '// Store keeps items.\ntype Store struct{ n int }\n\n// Box is generic.\ntype Box[T any] struct{ v T }\n\nfunc (s *Store) Save() {}\nfunc (s Store) Count() int { return s.n }\nfunc (b *Box[T]) Get() T { return b.v }\n',
        { count: 3, mentions: ["'Store.Save'", "'Store.Count'", "'Box.Get'"] }),
    ],
  },
  'solid/class-size': {
    invalid: [
      go('Go: 21 methods across pointer and value receivers all attach to their struct', structWith(21), { count: 1 }),
      go('Go: 21 methods on a generic receiver attach to the generic struct', structWith(21, true), { count: 1 }),
    ],
    valid: [go('Go: exactly 20 methods', structWith(20))],
  },
  'parameter-count': {
    invalid: [
      go('Go: grouped names each count (a, b, c int)', '// F takes seven.\nfunc F(a, b, c int, d, e string, f, g bool) {}\n', { count: 1 }),
      go('Go: unnamed parameters count', '// H takes seven.\nfunc H(int, string, int, string, int, string, bool) {}\n', { count: 1 }),
      go('Go: a method\'s parameters, not its receiver', '// S is a fixture.\ntype S struct{}\n\n// M takes seven.\nfunc (s *S) M(a, b, c, d, e, f, g int) {}\n', { count: 1 }),
    ],
    valid: [
      go('Go: six including a variadic', '// G takes six.\nfunc G(a, b, c, d, e int, args ...any) {}\n'),
      go('Go: six on a method; the receiver is not a parameter', '// S is a fixture.\ntype S struct{}\n\n// M takes six.\nfunc (s *S) M(a, b, c, d, e, f int) {}\n'),
    ],
  },
  'unreferenced-module': {
    valid: [
      program('an in-module import reaches every file of the package; a nested module resolves its own imports', '\t"fmt"\n\n\t"example.com/app/pkg/store"'),
      program('a third-party import resolves through the module\'s vendor tree', '\t"fmt"\n\n\t"example.com/app/pkg/store"\n\t"github.com/acme/util"',
        { 'vendor/github.com/acme/util/util.go': '// Package util helps.\npackage util\n\n// Help helps.\nfunc Help() {}\n' }),
    ],
    invalid: [
      program('a package nothing imports, and a look-alike module prefix resolves nothing', '\t"fmt"\n\n\t"example.com/app/pkg/store"\n\t_ "example.com/application/pkg/orphan"',
        { 'pkg/orphan/o.go': '// Package orphan is unused.\npackage orphan\n\n// O is unused.\nfunc O() {}\n' }, { count: 1 }),
    ],
  },
  'duplicate-string-literal': {
    invalid: [
      go('Go: a literal in goconst\'s positions (assigned, compared, returned, cased, listed) counts', 'var labels = []string{"order not found"}\n\n// F maps s.\nfunc F(s string) string {\n\tx := "order not found"\n\tif s == "order not found" {\n\t\treturn "order not found"\n\t}\n\tswitch s {\n\tcase "order not found":\n\t}\n\treturn x + labels[0]\n}\n',
        { count: 1, mentions: ['"order not found"'] }),
      ts('TypeScript: every position counts, call arguments included', "export function f(s: string): string {\n  if (s === 'order not found') throw new Error('order not found');\n  console.log('order not found');\n  return 'order not found' + s;\n}\n", { count: 1 }),
    ],
    valid: [
      go('Go: call arguments and + operands are not goconst positions', 'import "errors"\n\n// F fails.\nfunc F(s string) (string, error) {\n\tif s == "" {\n\t\treturn "", errors.New("order not found")\n\t}\n\tprintln("order not found", "order not found")\n\treturn "order not found" + s, nil\n}\n'),
    ],
  },
  'error-handling': {
    invalid: [
      go('a dropped error from a stdlib call in the table, whose result is used', discard(ATOI), { count: 1, mentions: ['strconv.Atoi'] }),
      go('a //nolint for another linter does not cover errcheck', discard(ATOI, ' //nolint:gosec'), { count: 1 }),
      go('"nolinting" is not a directive', discard(ATOI, ' // nolinting is not a directive'), { count: 1 }),
      go('a //nolint inside a string on the line above covers nothing', discard(ATOI, '', 'x := "//nolint:errcheck" // a string, then\n\t_ = x'), { count: 1 }),
      go('a two-result filepath.Abs', discard('filepath.Abs(s)', '', '', '"path/filepath"').replace('return n', 'return len(n)'), { count: 1 }),
      go('a stdlib call written as a statement drops its error silently', bare(REMOVE),
        { count: 1, mentions: ['`os.Remove` returns an error that this call statement drops', 'Handle or return the error: `if err := os.Remove(…); err != nil'] }),
      go('a two-result call statement: bind the error after a blank', bare('fmt.Fprintf(os.Stdout, "%s", p)', '(\n\t"fmt"\n\t"os"\n)'),
        { count: 1, mentions: ['`_, err := fmt.Fprintf(…)`', '`_, _ = fmt.Fprintf(…)`'] }),
      go('a same-package function returning an error, called as a statement',
        'import "os"\n\n// Clean removes p.\nfunc Clean(p string) {\n\tremove(p)\n}\n\nfunc remove(p string) error { return os.Remove(p) }\n',
        { count: 1, mentions: ['`remove` returns an error'] }),
      go('a golangci v2 config without the std-error-handling preset leaves errcheck\'s defaults', bare(REMOVE),
        { count: 1, ...golangci("version: '2'\nlinters:\n  enable:\n    - errcheck\n  exclusions:\n    presets:\n      - comments\n") }),
      go('golangci v1 with exclude-use-default: false reports what its preset would hide', bare(REMOVE),
        { count: 1, ...golangci('issues:\n  exclude-use-default: false\n') }),
      go('a method on a stdlib constructor\'s result drops its error', decode(DECODE),
        { count: 1, mentions: ['`json.NewDecoder(…).Decode` returns an error that this call statement drops', 'Handle or return the error: `if err := json.NewDecoder(…).Decode(…); err != nil'] }),
      go('a two-result method on a constructed reader', decode('bufio.NewReader(r).ReadString(\'\\n\')', '(\n\t"bufio"\n\t"io"\n)'),
        { count: 1, mentions: ['`_, err := bufio.NewReader(…).ReadString(…)`'] }),
      go('a constructed method dropped with `_` while its result is used',
        'import (\n\t"bufio"\n\t"io"\n)\n\n// First reads one line.\nfunc First(r io.Reader) string {\n\tline, _ := bufio.NewReader(r).ReadString(\'\\n\')\n\treturn line\n}\n',
        { count: 1, mentions: ['The error returned by `bufio.NewReader(…).ReadString` is discarded'] }),
      go('net/http.ListenAndServe always returns an error: it can fail', 'import "net/http"\n\n// Serve serves.\nfunc Serve() int {\n\tvar n int\n\terr := http.ListenAndServe(":80", nil)\n\terr = nil\n\t_ = err\n\treturn n\n}\n', { count: 1 }),
    ],
    valid: [
      go('a //nolint:errcheck with its reason', discard(ATOI, ' //nolint:errcheck // reason')),
      go('a bare //nolint', discard(ATOI, ' //nolint')),
      go('a //nolint listing errcheck on the comment line above', discard(ATOI, '', '//nolint:errcheck,gosec // reason')),
      go('crypto/rand.Read never fails, so its error is not dropped', discard('rand.Read(b)', '', '', '"crypto/rand"')),
      go('fmt.Println is in errcheck\'s default exclusions', bare('fmt.Println("done")', '"fmt"')),
      go('fmt.Fprintln to os.Stderr is in errcheck\'s default exclusions', bare('fmt.Fprintln(os.Stderr, p)', '(\n\t"fmt"\n\t"os"\n)')),
      go('fmt.Fprintf into a local strings.Builder cannot fail', bare('var sb strings.Builder\n\tfmt.Fprintf(&sb, "%s", p)', '(\n\t"fmt"\n\t"strings"\n)')),
      go('a bare drop with a comment saying why', bare('os.Remove(p) // best-effort cleanup; the caller already has the real error')),
      go('a bare drop under //nolint:errcheck', bare('os.Remove(p) //nolint:errcheck')),
      go('an explicit `_ =` dropping every result is the author\'s decision', bare('_ = os.Remove(p)')),
      go('a defer is out of scope', bare('defer os.Remove(p)')),
      go('a function with no error result, called as a statement', bare('os.Exit(1)')),
      go('the project\'s golangci std-error-handling preset accepts a bare os.Remove', bare(REMOVE),
        golangci("version: '2'\nlinters:\n  exclusions:\n    presets:\n      - std-error-handling\n")),
      go('the preset accepts printing into any writer', 'import (\n\t"fmt"\n\t"io"\n)\n\n// Say writes p.\nfunc Say(w io.Writer, p string) {\n\tfmt.Fprintln(w, p)\n}\n',
        golangci("version: '2'\nlinters:\n  exclusions:\n    presets: [std-error-handling]\n")),
      go('golangci v1 applies the preset by default', bare(REMOVE), golangci('linters:\n  enable:\n    - errcheck\n')),
      go('a method with no error result on a constructed reader', decode('bufio.NewReader(r).Reset(r)', '(\n\t"bufio"\n\t"io"\n)')),
      go('a write to a constructed bytes.Buffer cannot fail (its docs say err is always nil)', decode('bytes.NewBuffer(nil).WriteString("x")', '(\n\t"bytes"\n\t"io"\n)')),
      go('hash.Hash Write is in errcheck\'s default exclusions', decode('sha256.New().Write([]byte("x"))', '(\n\t"crypto/sha256"\n\t"io"\n)')),
      go('a method on a receiver held in a variable is out of scope', decode('d := json.NewDecoder(r)\n\td.Decode(v)')),
      go('a constructed method named in errcheck exclude-functions', decode(DECODE),
        golangci("version: '2'\nlinters:\n  settings:\n    errcheck:\n      exclude-functions:\n        - (*encoding/json.Decoder).Decode\n")),
      go('the std-error-handling preset accepts a constructed writer\'s Flush', decode('bufio.NewWriter(os.Stdout).Flush()', '(\n\t"bufio"\n\t"io"\n\t"os"\n)'),
        golangci("version: '2'\nlinters:\n  exclusions:\n    presets:\n      - std-error-handling\n")),
      go('a function named in errcheck exclude-functions', bare('os.Chmod(p, 0o600)'),
        golangci("version: '2'\nlinters:\n  settings:\n    errcheck:\n      exclude-functions:\n        - os.Chmod\n")),
    ],
  },
  'conventions/usage-pair': {
    invalid: [
      getter('Go: a getter that locks and never unlocks, against getters that defer the unlock', '\ts.mu.Lock()', { count: 1, mentions: ['Unlock'] }),
    ],
    valid: [
      getter('Go: the unlock deferred inside a function literal', '\ts.mu.Lock()\n\tdefer func() { s.mu.Unlock() }()'),
    ],
  },
  'dynamic-sql-construction': {
    invalid: [
      ...LOOSE_PATTERNS.map(([pattern, why]) => go(`a guard of ${pattern} does not settle the splice: ${why}`, guarded(pattern), { count: 1 })),
      go('SQL concatenated inline in the call', inline(''), { count: 1, mentions: ['col'] }),
      go('a #nosec for another rule above the call', inline('// #nosec G104 -- unrelated'), { count: 1 }),
      go('a concatenated parameter is named, with what proves it safe',
        'import (\n\t"context"\n\t"database/sql"\n)\n\n// Describe describes a table.\nfunc Describe(ctx context.Context, db *sql.DB, table string) error {\n\t_, err := db.QueryContext(ctx, "DESCRIBE TABLE "+table)\n\treturn err\n}\n',
        { count: 1, mentions: ['is built from `table`, which could not be proven to carry no caller value', 'pass it as a query parameter', 'fixed list of allowed names'] }),
      go('only the non-numeric Sprintf values are named',
        'import (\n\t"context"\n\t"database/sql"\n\t"fmt"\n)\n\n// Remove removes staged keys.\nfunc Remove(ctx context.Context, db *sql.DB, stage, key string, n int) error {\n\t_, err := db.QueryContext(ctx, fmt.Sprintf("REMOVE @%s/%s LIMIT %d", stage, key, n))\n\treturn err\n}\n',
        { count: 1, mentions: ['is built from `stage` and `key`, which'] }),
    ],
    valid: [
      ...IDENTIFIER_PATTERNS.map((pattern) => go(`a guard of ${pattern} proves identifier text`, guarded(pattern))),
      go('a reviewed #nosec G202 above the call', inline('// #nosec G202 -- columns are allowlisted')),
    ],
  },
  'sql-injection-risk': {
    valid: [
      go('a #nosec naming G202 on the concatenation', concat(' // #nosec G202 -- allowlisted')),
      go('a bare #nosec on the comment line above', concat('', '// #nosec')),
      go('a #nosec listing several rules, one of them covered', concat('', '// #nosec G104, G202 -- both reviewed')),
      go('a //nolint:gosec on the concatenation', concat(' //nolint:gosec // allowlisted')),
      go('a #nosec above a multi-line build covers a value on its second line',
        'import (\n\t"context"\n\t"database/sql"\n)\n\n// Load copies rows.\nfunc Load(ctx context.Context, tx *sql.Tx, target string) error {\n\t// #nosec G202 -- target is allowlisted\n\tinsert := `INSERT INTO ` +\n\t\ttarget + ` SELECT 1`\n\t_, err := tx.ExecContext(ctx, insert)\n\treturn err\n}\n'),
      go('a literal rewritten by a call that takes it is not dynamic, and the walk ends', query('\tquery := "SELECT id FROM t"\n\tquery = strings.ReplaceAll(query, "t", "u")')),
      go('a chain of rewrites that each take the variable ends', query('\tquery := "SELECT id FROM t"\n\tquery = strings.TrimSpace(query)\n\tquery = strings.ReplaceAll(query, "t", "u")\n\tquery = strings.ToLower(query)')),
      { name: 'sixty generated message types with chained accessors are judged in time', path: 'api/types.pb.go', code: accessorFile(60) },
    ],
    invalid: [
      go('a #nosec listing only another rule', concat('', '// #nosec G104 -- unrelated'), { count: 1 }),
      go('#nosecret is not #nosec', concat('', '// #nosecret'), { count: 1 }),
      go('a concatenation the call then rewrites is still dynamic', query('\tquery := "SELECT id FROM t ORDER BY " + col\n\tquery = strings.TrimSpace(query)'),
        { count: 1 }),
      go('held SQL run on a pgx/v5 connection', driverQuery('github.com/jackc/pgx/v5', 'pgx.Connect(ctx, url)'), { count: 1 }),
      go('held SQL run on a pgxpool pool', driverQuery('github.com/jackc/pgx/v5/pgxpool', 'pgxpool.New(ctx, url)'), { count: 1 }),
      go('a pgx/v5 function is a call into pgx, not this package\'s method of the same name',
        'import (\n\t"context"\n\n\t"github.com/jackc/pgx/v5"\n)\n\n// S is a store.\ntype S struct{}\n\n// QuoteIdent returns a fixed column.\nfunc (S) QuoteIdent(string) string { return "id" }\n\n'
        + '// Run runs it.\nfunc Run(ctx context.Context, url, col string) error {\n\th, _ := pgx.Connect(ctx, url)\n\tquery := "SELECT id FROM t ORDER BY " + pgx.QuoteIdent(col)\n\t_, err := h.Query(ctx, query)\n\treturn err\n}\n',
        { count: 1 }),
      go('a #nosec ending the code line above covers nothing', concat('', 'x := 1 // #nosec\n\t_ = x'), { count: 1 }),
    ],
  },
};
