import { describe, it, expect } from 'vitest';
import { errorHandlingFix } from './conventions.js';

describe('error-handling convention fix', () => {
  it('a Go panic among propagators is told to return the error, and when a panic is right', () => {
    const fix = errorHandlingFix('propagate', 'panic');
    expect(fix).toContain('return the error to the caller (`return …, err`');
    expect(fix).toContain('A panic is right only for a programming error that cannot happen at run time');
    expect(fix).toContain('code-audit dismiss <fingerprint>');
  });

  it('a promise chain among try/catch is told to await it, and when the chain is right', () => {
    const fix = errorHandlingFix('try-catch', 'promise-catch');
    expect(fix).toContain('await the call inside `try { … } catch (err) { … }`');
    expect(fix).toContain('If the promise cannot be awaited here (a callback that is not async)');
    expect(fix).toContain('`code-audit dismiss <fingerprint> --reason "…"`');
  });

  it('a shape with no named exception still gets the dismiss path', () => {
    expect(errorHandlingFix('try-catch', 'if-err')).toBe(
      'Do what the rest of the directory does: await the call inside `try { … } catch (err) { … }`, as the exemplar does. ' +
      'If this function must handle its error differently, dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).');
  });
});
