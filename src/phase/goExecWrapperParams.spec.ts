/**
 * command-injection-risk on Go: a program name that reaches exec.Command
 * through a wrapper's parameters is judged by what the package's callers pass.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor } from './producers.js';
import { commandInjectionRules } from './rules/securityDefects.js';
import type { SecurityCandidate } from '../facts/security.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** command-injection-risk findings over a set of Go files in one package. */
async function findings(sources: Record<string, string[]>) {
  const candidates: SecurityCandidate[] = [];
  const bindings: GoPackageBindingFact[] = [];
  for (const [file, lines] of Object.entries(sources)) {
    const parsed = await parseOne({ path: `/app/run/${file}`, content: lines.join('\n') });
    const securityProducer = fileProducerFor('security-candidates', 'go');
    const bindingsProducer = fileProducerFor('go-package-bindings', 'go');
    if (!parsed || !securityProducer || !bindingsProducer) throw new Error(`cannot produce facts for ${file}`);
    candidates.push(...(securityProducer.process(parsed) as SecurityCandidate[]));
    bindings.push(...(bindingsProducer.process(parsed) as GoPackageBindingFact[]));
  }
  const rule = commandInjectionRules[0];
  const facts = { 'security-candidates': candidates, 'go-package-bindings': bindings, 'cross-file-html': [] };
  return rule.analyze({ facts, thresholds: {} } as never);
}

/** Every fixture file's package clause. */
const PKG = 'package run';
/** A package var assigned only a literal. */
const PDF_VAR = 'var pdfTool = "qpdf"';

const WRAPPER = [
  PKG,
  'import ("context"; "os/exec"; "runtime")',
  'func runLimited(ctx context.Context, tool string, args ...string) *exec.Cmd {',
  '  name := tool',
  '  argv := args',
  '  if runtime.GOOS == "linux" { name = "prlimit"; argv = append([]string{tool}, args...) }',
  '  return exec.CommandContext(ctx, name, argv...)',
  '}',
  'func runTool(ctx context.Context, tool string, args ...string) *exec.Cmd {',
  '  return runLimited(ctx, tool, args...)',
  '}',
];

describe('Go exec program reached through wrapper parameters', () => {
  it('is clean when every caller passes a literal, a literal slice element, or a literal-only var', async () => {
    const out = await findings({
      'wrap.go': WRAPPER,
      'use.go': [
        PKG,
        'import "context"',
        PDF_VAR,
        'func probe(ctx context.Context) {',
        '  runTool(ctx, "pdftotext", "-v")',
        '  for _, args := range [][]string{{"qpdf", "--version"}, {"gs", "-v"}} { runTool(ctx, args[0], args[1:]...) }',
        '  runTool(ctx, pdfTool, "x")',
        '  runStrict(ctx, "pdfinfo", "y")',
        '}',
        'func runStrict(ctx context.Context, tool string, args ...string) { runTool(ctx, tool, args...) }',
      ],
      'use_test.go': [PKG, 'import "os"', 'func init() { pdfTool = os.Getenv("FAKE_PDF") }'],
    });
    expect(out).toEqual([]);
  });

  it('reports one caller that passes a request value', async () => {
    const out = await findings({
      'wrap.go': WRAPPER,
      'use.go': [
        PKG,
        'import ("context"; "net/http")',
        'func handle(ctx context.Context, r *http.Request) {',
        '  runTool(ctx, "pdftotext", "-v")',
        '  runTool(ctx, r.FormValue("tool"), "-v")',
        '}',
      ],
    });
    expect(out).toHaveLength(1);
    expect(out[0].message).toContain('parameter `tool` of runTool is passed `r.FormValue("tool")` at /app/run/use.go:5');
    expect(out[0].message).toContain('exec.Command starts no shell');
    expect(out[0].message).toContain('the risk is which program runs');
    expect(out[0].resolution?.summary).toBe('Pass a literal program at /app/run/use.go:5, or check it against an allowlist before exec.CommandContext.');
  });

  it('reports a package var a production file reassigns from a value', async () => {
    const out = await findings({
      'wrap.go': WRAPPER,
      'use.go': [
        PKG,
        'import ("context"; "os")',
        PDF_VAR,
        'func configure() { pdfTool = os.Getenv("PDF_TOOL") }',
        'func probe(ctx context.Context) { runTool(ctx, pdfTool, "x") }',
      ],
    });
    expect(out).toHaveLength(1);
  });

  it('still reports a shell running a computed script, worded as a shell', async () => {
    const out = await findings({
      'sh.go': [
        PKG,
        'import ("context"; "os/exec")',
        'func Run(ctx context.Context, userInput string) error { return exec.CommandContext(ctx, "sh", "-c", userInput).Run() }',
      ],
    });
    expect(out).toHaveLength(1);
    expect(out[0].message).toContain('starts a shell (sh -c) whose script is `userInput`');
    expect(out[0].message).not.toContain('starts no shell');
  });
  it('an element of a value that is not proven safe is not proven safe: os.Args[1], a request map entry', async () => {
    const out = await findings({
      'cli.go': [
        PKG,
        'import ("net/http"; "os"; "os/exec")',
        'func FromArgs() error { return exec.Command(os.Args[1]).Run() }',
        'func FromQuery(r *http.Request) error { return exec.Command(r.URL.Query()["tool"][0]).Run() }',
        'func FromHeader(r *http.Request) error { return exec.Command(r.Header["X-Tool"][0]).Run() }',
      ],
    });
    expect(out).toHaveLength(3);
  });

  it('an element of a literal map is value-free whatever the key', async () => {
    const out = await findings({
      'table.go': [
        PKG,
        'import "os/exec"',
        'var tools = map[string]string{"pdf": "qpdf", "img": "convert"}',
        'func Run(kind string) error { return exec.Command(tools[kind], "-v").Run() }',
      ],
    });
    expect(out).toEqual([]);
  });
  it('a package var another production file reassigns from a value is reported', async () => {
    const out = await findings({
      'wrap.go': WRAPPER,
      'use.go': [PKG, 'import "context"', PDF_VAR, 'func probe(ctx context.Context) { runTool(ctx, pdfTool, "x") }'],
      'config.go': [PKG, 'import "os"', 'func configure() { pdfTool = os.Getenv("PDF_TOOL") }'],
    });
    expect(out).toHaveLength(1);
  });
});
