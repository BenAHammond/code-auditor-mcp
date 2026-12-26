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
 * Methods are listed only where the receiver's type is known at the call
 * site: `constructors` maps each exported function whose first result is a
 * named type (`json.NewDecoder` → `*encoding/json.Decoder`) to that type, and
 * `methods` gives, per such type, the result count of each exported method
 * whose last result is `error`, so `json.NewDecoder(r).Decode(&v)` written as
 * a statement is known to drop an error.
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
				fn, ok := d.(*ast.FuncDecl)
				if !ok || fn.Doc == nil {
					continue
				}
				key := fn.Name.Name
				if fn.Recv != nil && len(fn.Recv.List) == 1 {
					t := fn.Recv.List[0].Type
					if s, ok := t.(*ast.StarExpr); ok {
						t = s.X
					}
					if g, ok := t.(*ast.IndexExpr); ok {
						t = g.X
					}
					id, ok := t.(*ast.Ident)
					if !ok {
						continue
					}
					key = id.Name + "." + key
				}
				out[key] = strings.Join(strings.Fields(fn.Doc.Text()), " ")
			}
		}
	}
	return out
}

type table struct {
	Functions    map[string]map[string]int    \`json:"functions"\`
	NeverFail    map[string][]string          \`json:"neverFail"\`
	Constructors map[string]map[string]string \`json:"constructors"\`
	Methods      map[string]map[string]int    \`json:"methods"\`
}

// errorMethods gives each exported method of t (its pointer method set for a
// defined non-interface type) whose last result is error, with its result
// count, leaving out what the declaring package's docs say cannot fail.
func errorMethods(t *types.Named, errType types.Type, docOf func(string) map[string]string) map[string]int {
	var ms *types.MethodSet
	if types.IsInterface(t) {
		ms = types.NewMethodSet(t)
	} else {
		ms = types.NewMethodSet(types.NewPointer(t))
	}
	out := map[string]int{}
	for i := 0; i < ms.Len(); i++ {
		m, ok := ms.At(i).Obj().(*types.Func)
		if !ok || !m.Exported() {
			continue
		}
		res := m.Type().(*types.Signature).Results()
		if res.Len() == 0 || !types.Identical(res.At(res.Len()-1).Type(), errType) {
			continue
		}
		owner := ""
		if r := m.Type().(*types.Signature).Recv(); r != nil {
			rt := r.Type()
			if p, ok := rt.(*types.Pointer); ok {
				rt = p.Elem()
			}
			if n, ok := rt.(*types.Named); ok {
				owner = n.Obj().Name()
			}
		}
		if m.Pkg() != nil && owner != "" && cannotFail.MatchString(docOf(m.Pkg().Path())[owner+"."+m.Name()]) {
			continue
		}
		out[m.Name()] = res.Len()
	}
	return out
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
	ctors := map[string]map[string]string{}
	methods := map[string]map[string]int{}
	docCache := map[string]map[string]string{}
	docOf := func(p string) map[string]string {
		if d, ok := docCache[p]; ok {
			return d
		}
		docCache[p] = docs(p)
		return docCache[p]
	}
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
		doc := docOf(p)
		for _, name := range scope.Names() {
			fn, ok := scope.Lookup(name).(*types.Func)
			if !ok || !fn.Exported() {
				continue
			}
			res := fn.Type().(*types.Signature).Results()
			// A constructor: its first result is a named type with methods
			// that can fail (generic types are left out).
			if res.Len() > 0 && fn.Type().(*types.Signature).TypeParams() == nil {
				rt, star := res.At(0).Type(), ""
				if ptr, ok := rt.(*types.Pointer); ok {
					rt, star = ptr.Elem(), "*"
				}
				if n, ok := rt.(*types.Named); ok && n.Obj().Pkg() != nil && n.Obj().Exported() && n.TypeArgs() == nil && n.Obj().Name() != "error" {
					key := n.Obj().Pkg().Path() + "." + n.Obj().Name()
					if _, seen := methods[key]; !seen {
						methods[key] = errorMethods(n, errType, docOf)
					}
					if len(methods[key]) > 0 {
						if ctors[p] == nil {
							ctors[p] = map[string]string{}
						}
						ctors[p][name] = star + key
					}
				}
			}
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
	for k, m := range methods {
		if len(m) == 0 {
			delete(methods, k)
		}
	}
	if err := enc.Encode(table{Functions: out, NeverFail: never, Constructors: ctors, Methods: methods}); err != nil {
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
  // cgo off: the exported signatures are the same, and a toolchain with no C
  // compiler (or a broken one) still loads every package (runtime/cgo, plugin).
  const json = execFileSync('go', ['run', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, CGO_ENABLED: '0' } });
  const { functions, neverFail, constructors, methods } = JSON.parse(json);
  const version = execFileSync('go', ['env', 'GOVERSION'], { encoding: 'utf8' }).trim();
  writeFileSync(outPath, JSON.stringify({ goVersion: version, functions, neverFail, constructors, methods }, null, 2) + '\n');
  const count = Object.values(functions).reduce((n, fns) => n + Object.keys(fns).length, 0);
  const never = Object.entries(neverFail).flatMap(([p, names]) => names.map((n) => `${p}.${n}`));
  process.stdout.write(`generate-go-stdlib-errors → ${count} functions in ${Object.keys(functions).length} packages (${version}); never fail: ${never.join(', ') || 'none'}\n`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
