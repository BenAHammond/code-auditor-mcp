/**
 * `resolveProjectConfig` is the one config resolution every entry point uses
 * (audit runner, daemon, `changed`, index sync, print-config). With no
 * `.codeauditor.json` it must yield the defaults — normalized against the
 * project root, never the process cwd — and with one it must find it walking up.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { loadConfig, resolveProjectConfig } from './configLoader.js';
import { getDefaultConfig } from './defaults.js';

const dirs: string[] = [];
function scratch(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('resolveProjectConfig', () => {
  it('with no config file, returns the default excludePaths resolved against the project root', async () => {
    const root = scratch('ca-resolve-noconfig-');
    const { config, configPath } = await resolveProjectConfig(root);
    expect(configPath).toBeNull();
    const expected = getDefaultConfig().excludePaths!.map((p) => resolve(root, p));
    expect(config.excludePaths).toEqual(expected);
    expect(config.excludePaths).toContain(resolve(root, '**/node_modules/**'));
  });

  it('normalizes defaults against the project root, not the process cwd', async () => {
    const root = scratch('ca-resolve-cwd-');
    expect(process.cwd()).not.toBe(root);
    const { config } = await loadConfig({ projectRoot: root });
    for (const p of config.excludePaths!) expect(p.startsWith(root)).toBe(true);
    for (const p of config.includePaths!) expect(p.startsWith(root)).toBe(true);
  });

  it('finds a config file in an ancestor and layers it over the defaults', async () => {
    const root = scratch('ca-resolve-up-');
    const sub = join(root, 'packages', 'a');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(root, '.codeauditor.json'), JSON.stringify({ excludePaths: ['packages/a/legacy/**'] }));
    const { config, configPath } = await resolveProjectConfig(sub);
    expect(configPath).toBe(join(root, '.codeauditor.json'));
    expect(config.excludePaths).toEqual([resolve(root, 'packages/a/legacy/**')]);
    // Other defaults still apply under the file's keys.
    expect(config.minSeverity).toBe(getDefaultConfig().minSeverity);
  });
});

describe('default includePaths', () => {
  it('covers every extension discovery finds, so applying the defaults drops no discovered file', async () => {
    const { ALL_EXTENSIONS } = await import('../utils/fileDiscovery.js');
    const include = getDefaultConfig().includePaths!;
    for (const ext of ALL_EXTENSIONS) expect(include).toContain(`**/*${ext}`);
  });
});
