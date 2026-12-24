/**
 * Go reader decisions end to end: go/doc's comment attachment (directly above,
 * never across a blank line or after trailing code; directive lines are not
 * text; a spec's own comment, else its group's), package documentation for a
 * library and for a command, and the dynamic-SQL walk over a variable
 * rewritten by a call that takes it. They replace the declarationDocs,
 * fileHeader and dynamicSqlCycle unit specs.
 */
import type { CaseSample, CaseSamples } from './types.js';

let n = 0;
/** A Go file in a package directory of its own, documented as a package. */
const go = (name: string, body: string, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path: `gr${n++}/p.go`, code: `// Package p is a fixture.\npackage p\n\n${body}`, ...more });

/** A Go file at `path` exactly as written (its package clause included). */
const file = (name: string, path: string, code: string, more: Partial<CaseSample> = {}): CaseSample => ({ name, path, code, ...more });

/** A function running `db.Query(query)` after `body` builds `query`. */
const query = (body: string): string =>
  `import (\n\t"database/sql"\n\t"strings"\n)\n\n// Run runs the query.\nfunc Run(db *sql.DB, col string) error {\n${body}\n\t_, err := db.Query(query)\n\t_ = strings.ToLower\n\treturn err\n}\n`;

/** Go reader cases by rule ID. */
export const GO_READER_CASES: CaseSamples = {
  'function-documentation': {
    invalid: [
      go('a comment separated by a blank line, or ending the line before, does not document', '// Near is documented.\nfunc Near() {}\n\n// Far is not.\n\nfunc Far() {}\n\nvar x = 1 // trailing\nfunc After() {}\n',
        { count: 2, mentions: ["'Far'", "'After'"] }),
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
  'sql-injection': {
    valid: [
      go('a literal rewritten by a call that takes it is not dynamic, and the walk ends', query('\tquery := "SELECT id FROM t"\n\tquery = strings.ReplaceAll(query, "t", "u")')),
      go('a chain of rewrites that each take the variable ends', query('\tquery := "SELECT id FROM t"\n\tquery = strings.TrimSpace(query)\n\tquery = strings.ReplaceAll(query, "t", "u")\n\tquery = strings.ToLower(query)')),
    ],
    invalid: [
      go('a concatenation the call then rewrites is still dynamic', query('\tquery := "SELECT id FROM t ORDER BY " + col\n\tquery = strings.TrimSpace(query)'),
        { count: 1, mentions: ['col'] }),
    ],
  },
};
