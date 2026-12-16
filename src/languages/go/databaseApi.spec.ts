import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import databaseApi from './database-api.json' with { type: 'json' };

/**
 * `database-api.json` names types and methods from each DB package's API. The
 * package's own declarations are the authority: every listed name must exist
 * in `go doc -all <package>`. A package that is not installed on this machine
 * (no Go toolchain, or a module absent from the cache) is reported skipped,
 * never assumed correct.
 */

/** `go doc -all` output for an installed package, or null when unavailable. */
function goDoc(pkg: string): string | null {
  try {
    return execFileSync('go', ['doc', '-all', pkg], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

const api = databaseApi as Record<string, { handleTypes: string[]; handleFunctions: string[]; handleMethods: string[]; statementMethods: string[] }>;

describe('database-api.json matches each package\'s declarations', () => {
  for (const [pkg, surface] of Object.entries(api)) {
    const doc = goDoc(pkg);
    it.skipIf(doc === null)(`${pkg}: every listed type, function and method is declared`, () => {
      const declaredTypes = new Set([...doc!.matchAll(/^type (\w+)\b/gm)].map((m) => m[1]));
      const declaredMethods = new Set([...doc!.matchAll(/^func (?:\([^)]*\) )?(\w+)\(/gm)].map((m) => m[1]));
      expect(surface.handleTypes.filter((t) => !declaredTypes.has(t))).toEqual([]);
      const methods = [...surface.handleFunctions, ...surface.handleMethods, ...surface.statementMethods];
      expect(methods.filter((m) => !declaredMethods.has(m))).toEqual([]);
    });
  }

  it('database/sql is checked on a machine with a Go toolchain (non-vacuous)', () => {
    const doc = goDoc('database/sql');
    if (doc === null) return; // no toolchain: the per-package case above is skipped and says so
    expect(doc).toMatch(/^func \(db \*DB\) QueryContext\(/m);
  });
});
