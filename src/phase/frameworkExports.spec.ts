/**
 * isFrameworkDefinedExport: the file's package depends on the framework, the
 * file is one the framework loads by name, and the framework names the export.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isFrameworkDefinedExport } from './frameworkExports.js';

let root: string;
const at = (...p: string[]): string => join(root, ...p);

beforeAll(() => {
  // A Next app whose checkout itself sits under a directory named `app`, and a
  // package beside it that does not depend on Next.
  root = mkdtempSync(join(tmpdir(), 'ca-fx-unit-'));
  mkdirSync(at('app', 'web', 'src', 'app', 'blog'), { recursive: true });
  mkdirSync(at('app', 'web', 'src', 'components'), { recursive: true });
  mkdirSync(at('lib'), { recursive: true });
  writeFileSync(at('app', 'web', 'package.json'), JSON.stringify({ dependencies: { next: '^15.0.0' } }));
  writeFileSync(at('lib', 'package.json'), JSON.stringify({ dependencies: {} }));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('isFrameworkDefinedExport', () => {
  it('a route segment config export of a page under the app directory', () => {
    expect(isFrameworkDefinedExport(at('app', 'web', 'src', 'app', 'blog', 'page.ts'), 'dynamic')).toBe(true);
  });

  it('an instrumentation hook in instrumentation.ts', () => {
    expect(isFrameworkDefinedExport(at('app', 'web', 'src', 'instrumentation.ts'), 'onRequestError')).toBe(true);
  });

  it('a name the framework does not define in that file', () => {
    expect(isFrameworkDefinedExport(at('app', 'web', 'src', 'instrumentation.ts'), 'SAMPLE_RATE')).toBe(false);
    expect(isFrameworkDefinedExport(at('app', 'web', 'src', 'app', 'blog', 'page.ts'), 'onRequestError')).toBe(false);
  });

  it('a page outside the app directory, even when the checkout sits under one named app', () => {
    expect(isFrameworkDefinedExport(at('app', 'web', 'src', 'components', 'page.ts'), 'dynamic')).toBe(false);
  });

  it('a package that does not depend on the framework', () => {
    expect(isFrameworkDefinedExport(at('lib', 'instrumentation.ts'), 'onRequestError')).toBe(false);
  });
});
