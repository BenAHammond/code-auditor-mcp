#!/usr/bin/env node
/**
 * Generate `src/languages/go/stdlib-error-results.json` from the installed Go
 * toolchain, never from a hand-maintained list: for every exported package-level
 * function of the standard library whose last result is `error`, its result
 * count. `error-handling` reads it to know that `data, _ := os.ReadFile(p)`
 * discards an error (two results, the last `error`).
 *
 * The toolchain's type checker is the authority (`go/types` over `go list std`);
 * internal and vendored packages are left out (no program can import them).
 * Methods are not listed: a receiver's type is not known at the call site.
 * A function whose doc comment says it cannot fail ("never returns an error",
 * "always returns … a nil error", crypto/rand.Read and math/rand.Read) is
 * moved to `neverFail`: discarding its error drops nothing.
 * A package the importer cannot load is printed, never skipped silently.
 *
 * Regenerate with:
 *
 *   node scripts/generate-go-stdlib-errors.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.join(__dirname, '..', 'src', 'languages', 'go', 'stdlib-error-results.json');

const program = `package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"os/exec"
	"regexp"
	"strings"
)

// "a nil error", never "a non-nil error" (net/http.ListenAndServe always fails).
var cannotFail = regexp.MustCompile(\`(?i)never returns an error|always returns[^.]*\\snil error|err is always nil\`)

// docs returns each top-level function's doc comment in package p.
func docs(p string) map[string]string {
	out := map[string]string{}
	bp, err := build.Import(p, "", build.FindOnly)
	if err != nil {
		return out
	}
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, bp.Dir, func(fi os.FileInfo) bool { return !strings.HasSuffix(fi.Name(), "_test.go") }, parser.ParseComments)
	if err != nil {
		return out
	}
	for _, pkg := range pkgs {
		for _, f := range pkg.Files {
			for _, d := range f.Decls {
				if fn, ok := d.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Doc != nil {
					out[fn.Name.Name] = strings.Join(strings.Fields(fn.Doc.Text()), " ")
				}
			}
		}
	}
	return out
}

type table struct {
	Functions map[string]map[string]int \`json:"functions"\`
	NeverFail map[string][]string       \`json:"neverFail"\`
}

func main() {
	list, err := exec.Command("go", "list", "std").Output()
	if err != nil {
		fmt.Fprintln(os.Stderr, "go list std:", err)
		os.Exit(1)
	}
	imp := importer.ForCompiler(token.NewFileSet(), "source", nil)
	errType := types.Universe.Lookup("error").Type()
	out := map[string]map[string]int{}
	never := map[string][]string{}
	failed := 0
	for _, p := range strings.Fields(string(list)) {
		if strings.HasPrefix(p, "vendor/") || p == "internal" || strings.HasPrefix(p, "internal/") ||
			strings.Contains(p, "/internal/") || strings.HasSuffix(p, "/internal") {
			continue
		}
		pkg, err := imp.Import(p)
		if err != nil {
			fmt.Fprintln(os.Stderr, "could not load", p+":", err)
			failed++
			continue
		}
		scope := pkg.Scope()
		doc := docs(p)
		for _, name := range scope.Names() {
			fn, ok := scope.Lookup(name).(*types.Func)
			if !ok || !fn.Exported() {
				continue
			}
			res := fn.Type().(*types.Signature).Results()
			if res.Len() == 0 || !types.Identical(res.At(res.Len()-1).Type(), errType) {
				continue
			}
			if cannotFail.MatchString(doc[name]) {
				never[p] = append(never[p], name)
				continue
			}
			if out[p] == nil {
				out[p] = map[string]int{}
			}
			out[p][name] = res.Len()
		}
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(table{Functions: out, NeverFail: never}); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, "packages not loaded:", failed)
}
`;

const dir = mkdtempSync(path.join(tmpdir(), 'go-stdlib-errors-'));
try {
  writeFileSync(path.join(dir, 'main.go'), program);
  writeFileSync(path.join(dir, 'go.mod'), 'module gen\n\ngo 1.21\n');
  const json = execFileSync('go', ['run', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  const { functions, neverFail } = JSON.parse(json);
  const version = execFileSync('go', ['env', 'GOVERSION'], { encoding: 'utf8' }).trim();
  writeFileSync(outPath, JSON.stringify({ goVersion: version, functions, neverFail }, null, 2) + '\n');
  const count = Object.values(functions).reduce((n, fns) => n + Object.keys(fns).length, 0);
  const never = Object.entries(neverFail).flatMap(([p, names]) => names.map((n) => `${p}.${n}`));
  process.stdout.write(`generate-go-stdlib-errors → ${count} functions in ${Object.keys(functions).length} packages (${version}); never fail: ${never.join(', ') || 'none'}\n`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
