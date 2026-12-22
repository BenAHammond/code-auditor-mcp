/**
 * Every finding tells the agent what to do: a suggestion, or a resolution whose
 * summary stands in. The type enforces it where findings are built literally;
 * remedyOf enforces it where a rule re-homes another emitter's violation.
 */
import { describe, expect, it } from 'vitest';
import { remedyOf } from './types.js';
import { recase } from '../core/conventionSignals.js';

describe('remedyOf', () => {
  const resolution = { action: 'split-class', summary: 'Split it.' };

  it('keeps a suggestion, a resolution, or both', () => {
    expect(remedyOf({ rule: 'r', suggestion: 'Do this.' })).toEqual({ suggestion: 'Do this.' });
    expect(remedyOf({ rule: 'r', resolution })).toEqual({ resolution });
    expect(remedyOf({ rule: 'r', suggestion: 'Do this.', resolution })).toEqual({ suggestion: 'Do this.', resolution });
  });

  it('fails loudly, naming the rule, when a finding carries neither', () => {
    expect(() => remedyOf({ rule: 'styles/z-index-singleton' })).toThrow(/^styles\/z-index-singleton: .*no suggestion and no resolution/);
    expect(() => remedyOf({ rule: 'r', suggestion: '' })).toThrow();
  });
});

describe('recase (the conventions/naming rename target)', () => {
  it('rewrites a name into each convention detectCase names', () => {
    expect(recase('LaunchMonitorWorkflow', 'camelCase')).toBe('launchMonitorWorkflow');
    expect(recase('loadUser', 'PascalCase')).toBe('LoadUser');
    expect(recase('loadUserById', 'snake_case')).toBe('load_user_by_id');
    expect(recase('load_user', 'kebab-case')).toBe('load-user');
    expect(recase('maxSize', 'UPPER_SNAKE')).toBe('MAX_SIZE');
  });

  it('leaves the name alone for a convention it does not know', () => {
    expect(recase('loadUser', 'Train-Case')).toBe('loadUser');
  });
});
