/**
 * Invariant rules read Go files: an import-ban on a Go import path, a
 * module-boundary crossed through the module path, and a naming rule on a Go
 * package's exports (constants included) all judge .go files. Each of these
 * once reported nothing (no import/export facts for a language without a
 * module system; no resolution of a module path; constants never read). An
 * import-ban can be scoped to one language's module system (`language`). An ast-pattern rule for Go is refused
 * when the config is read: its parser has no Go grammar, so it would never run.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { auditFiles } from '../../../test/hermetic/audit.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The module every case's Go files belong to. */
const GO_MOD = 'module example.com/app\n\ngo 1.22\n';

const WEB = 'package web\n\nimport (\n\t"io/ioutil"\n\t"strings"\n)\n\n// Read reads.\nfunc Read(p string) ([]byte, error) { return ioutil.ReadFile(p) }\n\n// Title titles.\nfunc Title(s string) string { return strings.ToUpper(s) }\n';

describe('invariant rules on a Go file', () => {
  it('reports an import-ban and a naming rule', async () => {
    const audit = await auditFiles({
      'go.mod': GO_MOD,
      '.codeauditor.json': JSON.stringify({
        rules: [
          { id: 'no-ioutil', kind: 'import-ban', severity: 'severe', module: 'io/ioutil', message: 'io/ioutil is deprecated: use io and os' },
          { id: 'web-exports', kind: 'naming', severity: 'high', path: 'web/**', exports: '^Z', message: 'web exports start with Z' },
        ],
      }),
      'web/web.go': WEB,
    });
    expect(audit.findings('no-ioutil').map((v) => [v.file, v.line])).toEqual([['web/web.go', 4]]);
    expect(audit.findings('web-exports').map((v) => v.file).sort()).toEqual(['web/web.go', 'web/web.go']);
  }, 60_000);

  it('reports a module-boundary crossed through the module path', async () => {
    const audit = await auditFiles({
      'go.mod': GO_MOD,
      '.codeauditor.json': JSON.stringify({
        rules: [{ id: 'web-not-db', kind: 'module-boundary', severity: 'severe', from: 'web/**', to: 'db/**', message: 'web reaches db through a service' }],
      }),
      'web/web.go': 'package web\n\nimport "example.com/app/db"\n\n// Load loads.\nfunc Load() string { return db.Get() }\n',
      'db/db.go': 'package db\n\n// Get gets.\nfunc Get() string { return "x" }\n',
    });
    expect(audit.findings('web-not-db').map((v) => [v.file, v.line])).toEqual([['web/web.go', 3]]);
  }, 60_000);

  it('judges exported constants by a naming rule, single and grouped', async () => {
    const audit = await auditFiles({
      'go.mod': GO_MOD,
      '.codeauditor.json': JSON.stringify({
        rules: [{ id: 'cfg-exports', kind: 'naming', severity: 'high', path: 'cfg/**', exports: '^Default', message: 'cfg exports start with Default' }],
      }),
      'cfg/cfg.go': 'package cfg\n\n// MaxConns caps connections.\nconst MaxConns = 10\n\nconst (\n\t// MaxBody caps bodies.\n\tMaxBody = 1 << 20\n\tminBody = 1\n)\n\n// DefaultTimeout is the timeout.\nvar DefaultTimeout = 5\n',
    });
    expect(audit.findings('cfg-exports').map((v) => v.message.match(/"(\w+)"/)?.[1] ?? v.message).sort()).toEqual(['MaxBody', 'MaxConns']);
  }, 60_000);

  it('scopes an import-ban to a language: Node\'s path is not Go\'s', async () => {
    const audit = await auditFiles({
      'package.json': '{"name":"p","type":"module"}\n',
      'go.mod': GO_MOD,
      '.codeauditor.json': JSON.stringify({
        rules: [
          { id: 'no-node-path', kind: 'import-ban', severity: 'high', module: 'path', language: 'typescript', message: 'use node:path' },
          { id: 'no-path-anywhere', kind: 'import-ban', severity: 'high', module: 'path', message: 'no path' },
        ],
      }),
      'web/web.go': 'package web\n\nimport "path"\n\n// Base names.\nfunc Base(p string) string { return path.Base(p) }\n',
      'src/a.ts': "import path from 'path';\n\nexport const base = path.basename('x');\n",
    });
    expect(audit.findings('no-node-path').map((v) => v.file)).toEqual(['src/a.ts']);
    expect(audit.findings('no-path-anywhere').map((v) => v.file).sort()).toEqual(['src/a.ts', 'web/web.go']);
  }, 60_000);

  it('refuses an import-ban language no module system has', async () => {
    const audit = await auditFiles({
      'go.mod': GO_MOD,
      '.codeauditor.json': JSON.stringify({ rules: [{ id: 'x', kind: 'import-ban', severity: 'high', module: 'path', language: 'rust' }] }),
      'web/web.go': WEB,
    });
    expect(audit.result.metadata?.diagnostics?.filter((d) => d.kind === 'config-error').map((d) => d.message).join('\n')).toMatch(/language|rust/);
  }, 60_000);

  it('refuses an ast-pattern rule for Go, saying what to use instead', async () => {
    const audit = await auditFiles({
      'go.mod': GO_MOD,
      '.codeauditor.json': JSON.stringify({
        rules: [{ id: 'no-title', kind: 'ast-pattern', severity: 'high', language: 'go', pattern: 'strings.Title($A)', message: 'no Title' }],
      }),
      'web/web.go': WEB,
    });
    expect(audit.result.metadata?.diagnostics?.filter((d) => d.kind === 'config-error').map((d) => d.message).join('\n')).toContain('cannot read Go');
  }, 60_000);
});
