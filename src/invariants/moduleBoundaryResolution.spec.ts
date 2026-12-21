/**
 * module-boundary judges the file an import names even when the import graph
 * left it unresolved. The graph resolves against the run's known file set; in a
 * scoped run that is the in-scope files plus the index's last sync, so a file
 * added since comes back `resolvedPath: null` though it exists. The engine then
 * resolves it itself, checking existence through the run's own source reader.
 * In memory: file data, the known set and the reader are plain values.
 */
import { describe, it, expect } from 'vitest';
import { checkRules, type FileImport, type InvariantRule } from './ruleEngine.js';

const PROJECT = '/proj';
const SOURCE = 'export {}';
const BOUNDARY: InvariantRule = {
  id: 'phase-walks-no-syntax',
  kind: 'module-boundary',
  severity: 'critical',
  from: 'src/phase/**',
  to: 'src/languages/{astUtils,dependencyExtractor}.ts',
} as InvariantRule;

const staticImport = (moduleSpecifier: string, line: number, resolvedPath: string | null): FileImport => ({
  moduleSpecifier, isStatic: true, isDynamic: false, isRequire: false, line, resolvedPath,
});

/** Runs the boundary over one importing file whose targets exist only in `onDisk`. */
function run(imports: FileImport[], onDisk: Record<string, string>) {
  const file = 'src/phase/probe.ts';
  return checkRules({
    rules: [BOUNDARY],
    files: [file],
    projectDir: PROJECT,
    knownFiles: new Set([`${PROJECT}/${file}`]),
    readSource: (absPath) => onDisk[absPath],
    fileData: new Map([[file, { imports, exports: [] }]]),
  });
}

describe('module-boundary over imports the graph left unresolved', () => {
  it('flags an ESM .js import of a .ts file outside the known set, at its line', () => {
    const result = run(
      [staticImport('../languages/astUtils.js', 1, null), staticImport('../languages/dependencyExtractor.js', 2, null)],
      { [`${PROJECT}/src/languages/astUtils.ts`]: SOURCE, [`${PROJECT}/src/languages/dependencyExtractor.ts`]: SOURCE },
    );
    expect(result.violations.map((v) => [v.ruleId, v.line])).toEqual([['phase-walks-no-syntax', 1], ['phase-walks-no-syntax', 2]]);
  });

  it('does not flag an unresolved import whose file does not exist', () => {
    expect(run([staticImport('../languages/astUtils.js', 1, null)], {}).violations).toEqual([]);
  });

  it('does not flag a bare package specifier', () => {
    expect(run([staticImport('web-tree-sitter', 1, null)], { [`${PROJECT}/src/languages/astUtils.ts`]: SOURCE }).violations).toEqual([]);
  });

  it('keeps the graph resolution when it found the file', () => {
    const result = run([staticImport('../languages/whatever.js', 3, 'src/languages/astUtils.ts')], {});
    expect(result.violations.map((v) => v.line)).toEqual([3]);
  });
});
