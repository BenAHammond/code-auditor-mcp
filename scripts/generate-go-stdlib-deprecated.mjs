#!/usr/bin/env node
/**
 * Generate `src/languages/go/stdlib-deprecated.json` from the installed Go
 * toolchain's own source, never from a hand-maintained list: every exported
 * package-level function of the standard library whose doc comment carries a
 * `Deprecated:` paragraph (the Go convention staticcheck SA1019 and pkg.go.dev
 * read), with that paragraph's text, which names the replacement. A package
 * whose package doc is deprecated (io/ioutil) is listed under `packages`.
 *
 * Internal and vendored packages are left out (no program can import them).
 * Methods are not listed: a receiver's type is not known at the call site.
 *
 * Regenerate with:
 *
 *   node scripts/generate-go-stdlib-deprecated.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.join(__dirname, '..', 'src', 'languages', 'go', 'stdlib-deprecated.json');

const program = `package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/build"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"strings"
)

type table struct {
	Packages  map[string]string            \`json:"packages"\`
	Functions map[string]map[string]string \`json:"functions"\`
}

// deprecated returns the text of a doc comment's "Deprecated:" paragraph, or "".
func deprecated(doc string) string {
	for _, para := range strings.Split(doc, "\\n\\n") {
		p := strings.TrimSpace(para)
		if strings.HasPrefix(p, "Deprecated:") {
			return strings.Join(strings.Fields(strings.TrimPrefix(p, "Deprecated:")), " ")
		}
	}
	return ""
}

func main() {
	list, err := exec.Command("go", "list", "std").Output()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	out := table{Packages: map[string]string{}, Functions: map[string]map[string]string{}}
	var failed []string
	for _, p := range strings.Fields(string(list)) {
		if strings.Contains(p, "internal") || strings.HasPrefix(p, "vendor/") {
			continue
		}
		bp, err := build.Import(p, "", build.FindOnly)
		if err != nil {
			failed = append(failed, p)
			continue
		}
		fset := token.NewFileSet()
		pkgs, err := parser.ParseDir(fset, bp.Dir, func(fi os.FileInfo) bool {
			return !strings.HasSuffix(fi.Name(), "_test.go")
		}, parser.ParseComments)
		if err != nil {
			failed = append(failed, p)
			continue
		}
		for name, pkg := range pkgs {
			if strings.HasSuffix(name, "_test") || name == "main" || name == "documentation" {
				continue
			}
			for _, f := range pkg.Files {
				if f.Doc != nil {
					if d := deprecated(f.Doc.Text()); d != "" {
						out.Packages[p] = d
					}
				}
				for _, decl := range f.Decls {
					fn, ok := decl.(*ast.FuncDecl)
					if !ok || fn.Recv != nil || !fn.Name.IsExported() || fn.Doc == nil {
						continue
					}
					if d := deprecated(fn.Doc.Text()); d != "" {
						if out.Functions[p] == nil {
							out.Functions[p] = map[string]string{}
						}
						out.Functions[p][fn.Name.Name] = d
					}
				}
			}
		}
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, "packages not loaded:", failed)
}
`;

const dir = mkdtempSync(path.join(tmpdir(), 'go-stdlib-deprecated-'));
try {
  writeFileSync(path.join(dir, 'main.go'), program);
  writeFileSync(path.join(dir, 'go.mod'), 'module gen\n\ngo 1.21\n');
  const json = execFileSync('go', ['run', '.'], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  const { packages, functions } = JSON.parse(json);
  const version = execFileSync('go', ['env', 'GOVERSION'], { encoding: 'utf8' }).trim();
  const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, typeof o[k] === 'object' ? sorted(o[k]) : o[k]]));
  writeFileSync(outPath, JSON.stringify({ goVersion: version, packages: sorted(packages), functions: sorted(functions) }, null, 2) + '\n');
  const count = Object.values(functions).reduce((n, fns) => n + Object.keys(fns).length, 0);
  process.stdout.write(`generate-go-stdlib-deprecated → ${count} functions in ${Object.keys(functions).length} packages, ${Object.keys(packages).length} deprecated packages (${version})\n`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
