/**
 * A finding names another file relative to the project root, and only the
 * root at the start of a path is removed: the root's text can recur inside a
 * path (root `/app`, file `/app/src/app/page.tsx`).
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect } from 'vitest';
import { rm } from 'fs/promises';
import { runAudit } from '../../auditRunner.js';
import { findingsOf, writeFiles, writeProject } from '../../../test/hermetic/audit.js';

/** A 20-line block the two functions share: one names the other as its first occurrence. */
const SHARED = Array.from({ length: 20 }, (_, i) => `  total += input.field${i} * ${i + 1};`).join('\n');

/** A module whose one function holds the shared block. */
const moduleWith = (name: string): string =>
  `/** Sums ${name}. */\nexport function ${name}(input: Record<string, number>): number {\n  let total = 0;\n${SHARED}\n  return total;\n}\n`;

describe('finding paths relative to the project root', () => {
  it('keeps the inner path when the root recurs inside it', async () => {
    const root = await writeProject({});
    try {
      // Nested under the root's own text, so the root recurs mid-path.
      const nested = `src/${root.slice(1)}`;
      await writeFiles(root, {
        'package.json': '{"name":"paths","version":"1.0.0"}',
        [`${nested}/first.ts`]: moduleWith('first'),
        [`${nested}/second.ts`]: moduleWith('second'),
      });
      const result = await runAudit({ projectRoot: root, indexFunctions: false, scope: 'all' });
      const clones = findingsOf(result, root, 'dry/structural-similarity');
      expect(clones).toHaveLength(1);
      const [clone] = clones;
      const other = `${nested}/first.ts:2`;
      for (const text of [clone.message, clone.suggestion, clone.resolution?.summary]) {
        expect(text).toContain(`at ${other}`);
        expect(text).not.toContain(`at ${root}/`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
