/**
 * solid/class-size has one method-count threshold, `solid.maxMethodsPerClass`,
 * set in a project's `.codeauditor.json`. The retired second key,
 * `solid.classMethodsThreshold`, is refused with a message naming the live one
 * rather than silently winning over it.
 *
 * Integration suite: the real runAudit over an in-memory project.
 */
import { describe, it, expect } from 'vitest';
import { auditFiles } from '../../../test/hermetic/audit.js';

/** A minimal package manifest marking the project root. */
const PACKAGE_JSON = JSON.stringify({ name: 'p' });

/** A class with `count` documented methods. */
function classWith(count: number): string {
  const methods = Array.from({ length: count }, (_, i) => `  /** Step ${i}. */\n  m${i}(): number { return ${i}; }`);
  return `/** Has many steps. */\nexport class Steps {\n${methods.join('\n')}\n}\n`;
}

/** A project config setting one solid key, with its rationale. */
function config(key: string, value: number): string {
  return JSON.stringify({
    analyzerConfigs: { solid: { [key]: value } },
    rationales: { [`solid.${key}`]: 'small classes in this test' },
  });
}

describe('the method-count threshold of solid/class-size', () => {
  it('maxMethodsPerClass set to 2 reports a class with 3 methods', async () => {
    const { findings } = await auditFiles({
      'package.json': PACKAGE_JSON,
      '.codeauditor.json': config('maxMethodsPerClass', 2),
      'src/steps.ts': classWith(3),
    });
    expect(findings('solid/class-size').map((f) => f.message)).toEqual([
      expect.stringContaining('has 3 methods, exceeding the maximum of 2'),
    ]);
  });

  it('classMethodsThreshold is refused, naming maxMethodsPerClass as the live key', async () => {
    await expect(auditFiles({
      'package.json': PACKAGE_JSON,
      '.codeauditor.json': config('classMethodsThreshold', 2),
      'src/steps.ts': classWith(3),
    })).rejects.toThrow(/classMethodsThreshold[\s\S]*analyzerConfigs\.solid\.maxMethodsPerClass/);
  });

  it('with neither key set, a class with 21 methods is reported against a maximum of 20 methods', async () => {
    const { findings } = await auditFiles({ 'package.json': PACKAGE_JSON, 'src/steps.ts': classWith(21) });
    expect(findings('solid/class-size').map((f) => f.message)).toEqual([
      expect.stringContaining('has 21 methods, exceeding the maximum of 20'),
    ]);
  });
});
