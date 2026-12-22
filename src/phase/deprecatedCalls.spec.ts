/**
 * deprecated-call: a call whose declaration is marked deprecated (typescript-eslint
 * no-deprecated; staticcheck SA1019 over Go `Deprecated:` doc paragraphs).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { tempDir } from '../__tests__/helpers/tempDir.js';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { DeprecationResolver, deprecatedCallNotes } from './deprecationCheck.js';
import { findImportedCalls } from '../languages/readers/importedCalls.js';
import table from '../languages/go/stdlib-deprecated.json' with { type: 'json' };
import { detectDeprecatedCalls } from './rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Write `files` under a fresh temp root and list the deprecated calls of `caller` as `line:construct:note`.
 * @param files - Relative path → content; `caller` must be among them.
 * @param caller - The calling file's relative path.
 * @returns One entry per deprecated call.
 */
async function deprecatedCalls(files: Record<string, string>, caller: string): Promise<string[]> {
  const root = tempDir('ca-deprecated-');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(caller);
  if (!adapter) throw new Error(`no adapter for ${caller}`);
  const source = files[caller];
  const ast = await adapter.parse(caller, source);
  const resolver = new DeprecationResolver();
  return findImportedCalls(ast.root, source, adapter.name).flatMap((c) => {
    const note = resolver.noteFor(path.join(root, caller), c, adapter.name);
    return note === null ? [] : [`${c.line}:${c.construct}:${note}`];
  });
}

describe('deprecated-call — TypeScript', () => {
  it('reports a call to an in-repo @deprecated export, not its replacement', async () => {
    expect(await deprecatedCalls({
      'src/api.ts': '/** @deprecated use fetchUser */\nexport function getUser(): number { return 1; }\n\n/** Fetch a user. */\nexport async function fetchUser(): Promise<number> { return 1; }\n',
      'src/page.ts': "import { getUser, fetchUser } from './api.js';\n\nexport const a = getUser();\nexport const b = fetchUser();\n",
    }, 'src/page.ts')).toEqual(['3:getUser:use fetchUser']);
  });

  it('a prose mention of `@deprecated` is not the tag; a block tag line is', async () => {
    expect(await deprecatedCalls({
      'src/notes.ts': '/** Reads `@deprecated` JSDoc on exports, and the @deprecated tag mid-sentence. */\nexport class Notes {}\n\n' +
        '/**\n * Old reader.\n * @deprecated use Notes\n */\nexport class OldNotes {}\n',
      'src/use.ts': "import { Notes, OldNotes } from './notes.js';\n\nexport const a = new Notes();\nexport const b = new OldNotes();\n",
    }, 'src/use.ts')).toEqual(['4:OldNotes:use Notes']);
  });

  it('follows an alias and a default import, and ignores package imports', async () => {
    expect(await deprecatedCalls({
      'src/legacy.ts': '/**\n * Old client.\n * @deprecated Use Client.\n */\nexport default class OldClient {}\n',
      'src/api.ts': '/** @deprecated */\nexport const load = (): number => 1;\n',
      'src/page.ts': "import OldClient from './legacy';\nimport { load as fetchIt } from './api.js';\nimport { load } from 'some-pkg';\n\nexport const c = new OldClient();\nexport const d = fetchIt();\nexport const e = load();\n",
    }, 'src/page.ts')).toEqual(['5:OldClient:Use Client.', '6:fetchIt:']);
  });
});

describe('deprecated-call — Go', () => {
  it('reports ioutil.ReadFile with its replacement, not os.ReadFile', async () => {
    expect(await deprecatedCalls({
      'go.mod': 'module example.com/svc\n\ngo 1.22\n',
      'main.go': 'package main\n\nimport (\n\t"io/ioutil"\n\t"os"\n)\n\nfunc main() {\n\tdata, err := ioutil.ReadFile("p")\n\t_, _ = os.ReadFile("p")\n\t_, _ = data, err\n}\n',
    }, 'main.go')).toEqual(['9:ioutil.ReadFile:As of Go 1.16, this function simply calls os.ReadFile.']);
  });

  it('reports an in-repo Deprecated: function from another package of the module', async () => {
    expect(await deprecatedCalls({
      'go.mod': 'module example.com/svc\n\ngo 1.22\n',
      'store/store.go': 'package store\n\n// Get loads a row.\n//\n// Deprecated: use Load.\nfunc Get(id string) string { return id }\n\n// Load loads a row.\nfunc Load(id string) string { return id }\n',
      'cmd/main.go': 'package main\n\nimport "example.com/svc/store"\n\nfunc main() {\n\t_ = store.Get("a")\n\t_ = store.Load("a")\n}\n',
    }, 'cmd/main.go')).toEqual(['6:store.Get:use Load.']);
  });
});

describe('deprecated-call — the rule', () => {
  it('reports a Go deprecated stdlib call as a deprecated-call finding naming the replacement', async () => {
    const root = tempDir('ca-deprecated-rule-');
    writeFileSync(path.join(root, 'go.mod'), 'module example.com/svc\n');
    const source = 'package main\n\nimport "io/ioutil"\n\nfunc main() {\n\t_, _ = ioutil.ReadFile("p")\n}\n';
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('main.go');
    if (!adapter) throw new Error('no Go adapter');
    const ast = await adapter.parse('main.go', source);
    const facts = findImportedCalls(ast.root, source, 'go').map((c) => ({ ...c, file: 'main.go', language: 'go' }));
    const findings = detectDeprecatedCalls(deprecatedCallNotes(facts, root));
    expect(findings.map((f) => f.ruleId)).toEqual(['deprecated-call']);
    expect(findings[0].line).toBe(6);
    expect(findings[0].message).toContain('os.ReadFile');
  });
});

describe('stdlib-deprecated.json', () => {
  it('is the toolchain\'s word: ioutil.ReadFile is deprecated in favour of os.ReadFile', () => {
    const functions = table.functions as Record<string, Record<string, string>>;
    expect(functions['io/ioutil']?.ReadFile).toMatch(/os\.ReadFile/);
    expect(functions.os?.ReadFile).toBeUndefined();
    let doc: string | null = null;
    try {
      doc = execFileSync('go', ['doc', 'io/ioutil.ReadFile'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      doc = null; // no Go toolchain: the table alone is checked
    }
    if (doc !== null) expect(doc).toMatch(/Deprecated:/);
  });
});
