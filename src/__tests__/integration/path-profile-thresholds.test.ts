/**
 * A path profile's overrides set the rules' thresholds for the files it
 * matches. The phase rules read one set of thresholds per run, so overrides
 * (documented as `"overrides": { "requireFunctionDocs": true }` for `src/**`)
 * reached none of them: accepted, displayed by `config effective`, and inert.
 * Now a rule whose thresholds a profile changes runs again for that profile's
 * files with them. An override no analyzer reads, or of the wrong kind, is
 * refused rather than silently ignored.
 *
 * Integration suite: a real audit of a temporary project on the in-memory
 * filesystem, its .codeauditor.json read as a project's is.
 */
import { describe, it, expect } from 'vitest';
import { auditFiles } from '../../../test/hermetic/audit.js';

/** An undocumented exported function of `n` body lines, named `name`. */
const longFunction = (name: string, n: number): string =>
  `export function ${name}(x: number): number {\n${Array.from({ length: n }, (_, i) => `  x += ${i};`).join('\n')}\n  return x;\n}\n`;

const SOURCES = {
  'package.json': '{"name":"p","type":"module"}\n',
  'src/app.ts': longFunction('appWork', 60),
  'scripts/tool.ts': longFunction('toolWork', 60),
};

/** The files (by top directory) each rule reports on, after an audit under this config. */
async function reported(config: object, rules: RegExp): Promise<Record<string, string[]>> {
  const audited = await auditFiles({ ...SOURCES, '.codeauditor.json': JSON.stringify(config) });
  const out: Record<string, string[]> = {};
  for (const v of audited.findings(rules)) {
    const dir = v.file.includes('/scripts/') ? 'scripts' : 'src';
    out[v.rule] = [...new Set([...(out[v.rule] ?? []), dir])].sort();
  }
  return out;
}

describe('a path profile\'s overrides', () => {
  it('lower a size limit for the files the profile matches only', async () => {
    expect(await reported({}, /^function-length$/)).toEqual({});
    const config = { pathProfiles: [{ name: 'strict', paths: ['src/**'], overrides: { maxLinesPerMethod: 50 } }] };
    expect(await reported(config, /^function-length$/)).toEqual({ 'function-length': ['src'] });
  }, 120_000);

  it('turn a rule off for the files the profile matches only', async () => {
    const config = { pathProfiles: [{ name: 'tools', paths: ['scripts/**'], overrides: { requireFunctionDocs: false } }] };
    expect(await reported(config, /^function-documentation$/)).toEqual({ 'function-documentation': ['src'] });
  }, 120_000);

  it('turn on, for the files the profile matches, a rule the project turned off', async () => {
    const config = {
      analyzerConfigs: { documentation: { requireFunctionDocs: false } },
      pathProfiles: [{ name: 'strict', paths: ['src/**'], overrides: { requireFunctionDocs: true } }],
    };
    expect(await reported(config, /^function-documentation$/)).toEqual({ 'function-documentation': ['src'] });
  }, 120_000);

  it('refuse an override no analyzer reads, naming it', async () => {
    const config = { pathProfiles: [{ name: 'typo', paths: ['src/**'], overrides: { maxLinesPerMethd: 50 } }] };
    await expect(auditFiles({ ...SOURCES, '.codeauditor.json': JSON.stringify(config) })).rejects.toThrow(/"maxLinesPerMethd" is no analyzer setting/);
  }, 120_000);

  it('refuse an override of the wrong kind', async () => {
    const config = { pathProfiles: [{ name: 'kind', paths: ['src/**'], overrides: { maxLinesPerMethod: '50' } }] };
    await expect(auditFiles({ ...SOURCES, '.codeauditor.json': JSON.stringify(config) })).rejects.toThrow(/"maxLinesPerMethod" must be a number, not a string/);
  }, 120_000);
});
