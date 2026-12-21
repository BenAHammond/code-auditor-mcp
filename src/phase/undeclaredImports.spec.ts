/**
 * undeclared-import: a package import no manifest declares (eslint-plugin-import
 * no-extraneous-dependencies; Go modules' require list).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { packageName } from '../languages/typescript/dependencyJudge.js';
import { DependencyJudge } from './dependencyCheck.js';
import { findPackageImports } from '../languages/readers/packageImports.js';
import { parseGoRequires } from '../languages/go/goModules.js';
import { undeclaredImportFindings } from './rules/shortcuts.js';
import { CORPUS_PRODUCERS } from './producers.js';

let root: string;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  root = mkdtempSync(path.join(tmpdir(), 'ca-undeclared-'));
  const write = (rel: string, text: string): void => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  };
  write('package.json', JSON.stringify({ name: 'repo', private: true, devDependencies: { vitest: '1' }, workspaces: ['packages/*'] }));
  write('packages/app/package.json', JSON.stringify({ name: '@repo/app', dependencies: { zod: '3' }, devDependencies: { '@types/express': '4' } }));
  write('packages/lib/package.json', JSON.stringify({ name: '@repo/lib' }));
  write('packages/lib/index.js', 'export {};');
  write('packages/app/test.importmap.json', JSON.stringify({ imports: { '@repo/real-db': '../db/src/index.ts' } }));
  write('packages/core/package.json', JSON.stringify({ name: '@repo/core' }));
  write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n  - "!**/test/**"\n');
  mkdirSync(path.join(root, 'node_modules/@repo'), { recursive: true });
  symlinkSync(path.join(root, 'packages/lib'), path.join(root, 'node_modules/@repo/lib'));
  write('svc/go.mod', 'module example.com/svc\n\ngo 1.22\n\nrequire (\n\tgithub.com/google/uuid v1.6.0\n\tgolang.org/x/sync v0.7.0 // indirect\n)\n\nrequire github.com/pkg/errors v0.9.1\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * The undeclared packages of `source` parsed as `rel` under the fixture root.
 * @param rel - The file's path under the fixture root; its extension picks the language.
 * @param source - The source text.
 * @returns One `line:name` per undeclared import.
 */
async function undeclared(rel: string, source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(rel);
  if (!adapter) throw new Error(`no adapter for ${rel}`);
  const ast = await adapter.parse(rel, source);
  const judge = new DependencyJudge();
  const file = path.join(root, rel);
  return findPackageImports(ast.root, source, adapter.name).flatMap((imp) => {
    const name = judge.undeclared(file, { ...imp, language: adapter.name }, root)?.name;
    return name ? [`${imp.line}:${name}`] : [];
  });
}

describe('undeclared-import — TypeScript', () => {
  it('reports a package no package.json declares, in every import form', async () => {
    expect(await undeclared('packages/app/src/a.ts', [
      "import { z } from 'zod';",
      "import express from 'express';",
      "const pad = require('left-pad');",
      "const chalk = await import('chalk');",
      "export { thing } from '@acme/ghost/sub';",
    ].join('\n'))).toEqual(['2:express', '3:left-pad', '4:chalk', '5:@acme/ghost']);
  });

  it('accepts builtins, relative paths, schemes, root devDependencies, workspace members, own name, an uninstalled workspace member, an import-map key and @types for type-only', async () => {
    expect(await undeclared('packages/app/src/b.ts', [
      "import fs from 'node:fs';",
      "import { readFile } from 'fs/promises';",
      "import { x } from './x.js';",
      "import { describe } from 'vitest';",
      "import { lib } from '@repo/lib';",
      "import { self } from '@repo/app/util';",
      "import type { Request } from 'express';",
      "import { env } from 'cloudflare:workers';",
      "import data from '#internal/data';",
      "import { core } from '@repo/core';",
      "import { db } from '@repo/real-db';",
    ].join('\n'))).toEqual([]);
  });

  it('names the package a deep specifier belongs to', () => {
    expect(packageName('lodash/fp')).toBe('lodash');
    expect(packageName('@scope/pkg/deep/x')).toBe('@scope/pkg');
  });
});

describe('undeclared-import — Go', () => {
  it('reports an import path the stdlib, the module and its requires do not provide', async () => {
    expect(await undeclared('svc/main.go', [
      'package main',
      '',
      'import (',
      '\t"fmt"',
      '\t"example.com/svc/internal/store"',
      '\t"github.com/google/uuid"',
      '\t"golang.org/x/sync/errgroup"',
      '\t"github.com/pkg/errors"',
      '\t"github.com/acme/ghost/client"',
      ')',
    ].join('\n'))).toEqual(['9:github.com/acme/ghost/client']);
  });

  it('the rule reports a Go import of an undeclared module as an undeclared-import finding', async () => {
    const source = 'package main\n\nimport "github.com/acme/ghost"\n';
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('main.go');
    if (!adapter) throw new Error('no Go adapter');
    const ast = await adapter.parse('main.go', source);
    const facts = findPackageImports(ast.root, source, 'go').map((i) => ({ ...i, file: 'svc/main.go', language: 'go' }));
    const findings = undeclaredImportFindings(CORPUS_PRODUCERS['undeclared-packages'].process({ 'package-imports': facts }, { projectRoot: root }));
    expect(findings.map((f) => f.ruleId)).toEqual(['undeclared-import']);
    expect(findings.map((f) => `${f.line}:${f.symbol}`)).toEqual(['3:github.com/acme/ghost']);
  });

  it('reads single-line and block requires, indirect ones included', () => {
    expect(parseGoRequires('module m\nrequire (\n\ta.com/x v1 // indirect\n\t// comment\n\tb.com/y v2\n)\nrequire c.com/z v3\n'))
      .toEqual(['a.com/x', 'b.com/y', 'c.com/z']);
  });
});
