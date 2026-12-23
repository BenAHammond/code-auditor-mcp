/**
 * A dismissal is committed with the repository, so it must clear the same
 * finding in every checkout of it, wherever that checkout lives on disk. Two
 * checkouts here are two path prefixes; the repository-root lookup is replaced
 * so no directory has to exist.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { buildDismissalEntry, matchDismissals } from './dismissals.js';
import { buildFingerprintInput, fingerprint, setRepositoryRootLookup } from './fingerprint.js';
import type { Violation } from './types.js';

const CHECKOUT_A = '/work/alice/project';
const CHECKOUT_B = '/ci/builds/7/project';
/** Any dismissal reason; its text plays no part in matching. */
const REASON = 'proven safe';

function finding(checkout: string): Violation {
  return {
    analyzer: 'shortcuts',
    rule: 'type-escape',
    severity: 'critical',
    message: 'Type escape: `any`',
    file: `${checkout}/src/languages/syntaxShape.ts`,
    line: 294,
    enclosingSymbol: 'any',
  } as Violation;
}

function rootsAt(...checkouts: string[]): (dir: string) => string | null {
  return (dir) => checkouts.find((c) => dir === c || dir.startsWith(`${c}/`)) ?? null;
}

afterEach(() => setRepositoryRootLookup(null));

describe('dismissals across checkouts', () => {
  it('a committed dismissal clears the finding in another checkout', () => {
    setRepositoryRootLookup(rootsAt(CHECKOUT_A, CHECKOUT_B));
    const entry = buildDismissalEntry(finding(CHECKOUT_A), REASON, '5.7.0');

    const match = matchDismissals([finding(CHECKOUT_B)], { schemaVersion: 1, entries: [entry] });

    expect(match.dismissed).toHaveLength(1);
    expect(match.active).toHaveLength(0);
  });

  it('a dismissal records the repository-relative file', () => {
    setRepositoryRootLookup(rootsAt(CHECKOUT_A));
    expect(buildDismissalEntry(finding(CHECKOUT_A), REASON, '5.7.0').file).toBe('src/languages/syntaxShape.ts');
  });

  it('an existing absolute-path entry still matches where it was written', () => {
    setRepositoryRootLookup(rootsAt(CHECKOUT_A));
    const v = finding(CHECKOUT_A);
    // The entry as written before fingerprints were repository-relative.
    const legacy = {
      ...buildDismissalEntry(v, REASON, '5.6.0'),
      fingerprint: fingerprint({ ...buildFingerprintInput(v), file: v.file }),
    };

    const match = matchDismissals([v], { schemaVersion: 1, entries: [legacy] });

    expect(match.dismissed).toHaveLength(1);
  });
});
