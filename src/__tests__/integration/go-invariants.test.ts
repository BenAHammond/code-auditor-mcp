/**
 * Invariant rules read Go files: an import-ban on a Go import path and a
 * naming rule on a Go package's exports both judge .go files, which reported
 * nothing before (their import/export facts were never collected for a
 * language without a module system). An ast-pattern rule for Go is refused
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

const WEB = 'package web\n\nimport (\n\t"io/ioutil"\n\t"strings"\n)\n\n// Read reads.\nfunc Read(p string) ([]byte, error) { return ioutil.ReadFile(p) }\n\n// Title titles.\nfunc Title(s string) string { return strings.ToUpper(s) }\n';

describe('invariant rules on a Go file', () => {
  it('reports an import-ban and a naming rule', async () => {
    const audit = await auditFiles({
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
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

  it('refuses an ast-pattern rule for Go, saying what to use instead', async () => {
    const audit = await auditFiles({
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
      '.codeauditor.json': JSON.stringify({
        rules: [{ id: 'no-title', kind: 'ast-pattern', severity: 'high', language: 'go', pattern: 'strings.Title($A)', message: 'no Title' }],
      }),
      'web/web.go': WEB,
    });
    expect(audit.result.metadata?.diagnostics?.filter((d) => d.kind === 'config-error').map((d) => d.message).join('\n')).toContain('cannot read Go');
  }, 60_000);
});
