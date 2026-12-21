/**
 * The Go file-header reader: a library package is documented by
 * `// Package name …`; a command (`package main`) by any comment directly
 * above its package clause, and its finding names the command, not a package
 * called after its directory. In-memory sources, judged through the rule.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../index.js';
import { readGoFileHeader } from './fileHeader.js';
import { undocumentedUnits } from '../../core/fileDocumentation.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The rule's messages for one Go file at `path`. */
async function findings(path: string, source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(path);
  if (!adapter) throw new Error('no Go adapter');
  const ast = await adapter.parse(path, source);
  return undocumentedUnits(readGoFileHeader({ file: path, ast, adapter, source }), undefined).map((u) => u.message);
}

describe('Go package documentation', () => {
  it('a command documented by a comment above `package main` passes, whatever its first word', async () => {
    expect(await findings('/r/cmd/some-tool/main.go', '// Command some-tool prints a plan.\npackage main\n\nfunc main() {}\n')).toEqual([]);
    expect(await findings('/r/cmd/some-tool/main.go', '// Some-tool prints a plan and exits.\n// It never writes.\npackage main\n')).toEqual([]);
  });

  it('an undocumented command is named as a command, with a remedy that is valid Go', async () => {
    const [message] = await findings('/r/cmd/some-tool/main.go', 'package main\n\nfunc main() {}\n');
    expect(message).toBe("Command 'some-tool' (package main) has no package comment (a comment directly above `package main` saying what the program does, e.g. // Some-tool …) in any of its files");
    expect(message).not.toContain('// Package some-tool');
  });

  it('a comment separated from `package main` by a blank line does not document the command', async () => {
    expect(await findings('/r/cmd/tool/main.go', '// Copyright notice.\n\npackage main\n')).toHaveLength(1);
  });

  it('a library package is judged as before', async () => {
    expect(await findings('/r/internal/cache/redis.go', '// Package cache keeps hot rows.\npackage cache\n')).toEqual([]);
    expect(await findings('/r/internal/cache/redis.go', 'package cache\n')).toEqual([
      "Package 'cache' has no package comment (// Package cache …) in any of its files",
    ]);
    expect(await findings('/r/internal/cache/redis.go', '// Cache keeps hot rows.\npackage cache\n')).toHaveLength(1);
  });
});
