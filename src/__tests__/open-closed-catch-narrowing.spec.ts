/**
 * solid/open-closed — narrowing a caught value by class is not a type switch.
 *
 * `catch (e) { if (e instanceof ContextualError) throw e; … }` is the language's
 * only typed-catch idiom. It is exempt syntactically (the `instanceof` subject
 * is the catch clause's bound parameter, or a local aliasing it), so it holds
 * even when the target's `extends Error` chain does not resolve — the shape of
 * the live reproduction (src/codeIndexDB.ts, diff-scoped run where the error's
 * declaring file is not in the resolution fact). A real type switch over domain
 * objects — including one inside a catch on a non-caught subject — still fires.
 *
 * The rule counts only `instanceof` binary expressions; `err.name === 'XError'`
 * and `err.code === 'ENOENT'` are never counted, so they stay unflagged.
 *
 * Fixtures never put a class at line 1 column 1: such a class resolves to the
 * `program` node (same start position) and inherits the whole file's
 * `instanceof`s — a separate, pre-existing defect filed on its own card.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runFileSymbolsSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The open-closed findings over a single-file fixture. */
async function ocp(source: string) {
  const findings = await runFileSymbolsSlice([{ path: 'fixture.ts', content: source }]);
  return findings.filter((f) => f.ruleId === 'solid/open-closed');
}

describe('solid/open-closed — caught error discrimination is exempt', () => {
  it('does not flag an early rethrow of a known error class (target unresolved, imported)', async () => {
    const src = `import { ContextualError } from './errors.js';
class Store {
  async init() {
    try { await this.prepare(); }
    catch (e: unknown) {
      if (e instanceof ContextualError) throw e;
      throw new ContextualError('wrap', {}, e instanceof Error ? e : undefined);
    }
  }
  private async prepare() {}
}
`;
    expect(await ocp(src)).toEqual([]);
  });

  it('does not flag a ternary on the caught value', async () => {
    const src = `import { HttpError } from './http.js';
class Client {
  run() {
    try { this.go(); }
    catch (err) { return err instanceof HttpError ? err.status : 500; }
  }
  go() {}
}
`;
    expect(await ocp(src)).toEqual([]);
  });

  it('does not flag an alias of the caught value (const x = e as T)', async () => {
    const src = `import { ParseError } from './p.js';
class Loader {
  load() {
    try { this.parse(); }
    catch (e) {
      const failure = e as unknown;
      if ((failure) instanceof ParseError) { return null; }
      throw failure;
    }
  }
  parse() {}
}
`;
    expect(await ocp(src)).toEqual([]);
  });

  it('does not flag .name / .code discrimination on the caught value', async () => {
    const src = `// fixture (no class at 1:1 — see note at top)
class Fs {
  read() {
    try { this.open(); }
    catch (err: any) {
      if (err.name === 'AbortError') return;
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }
  open() {}
}
`;
    expect(await ocp(src)).toEqual([]);
  });
});

describe('solid/open-closed — real type switches still fire', () => {
  it('flags instanceof dispatch over domain types', async () => {
    const src = `// fixture (no class at 1:1 — see note at top)
class Circle {}
class Square {}
class Area {
  compute(shape: unknown) {
    if (shape instanceof Circle) return 1;
    else if (shape instanceof Square) return 2;
    return 0;
  }
}
`;
    const f = await ocp(src);
    expect(f).toHaveLength(1);
    expect(f[0].symbol).toBe('Area');
  });

  it('flags a domain type switch inside a catch on a non-caught subject', async () => {
    const src = `// fixture (no class at 1:1 — see note at top)
class Circle {}
class Square {}
class Renderer {
  draw(shape: unknown) {
    try { this.paint(); }
    catch (e) {
      if (shape instanceof Circle) return 'c';
      if (shape instanceof Square) return 's';
      throw e;
    }
  }
  paint() {}
}
`;
    const f = await ocp(src);
    expect(f).toHaveLength(1);
    expect(f[0].symbol).toBe('Renderer');
  });

  it('flags when a nested function parameter shadows the catch binding', async () => {
    const src = `// fixture (no class at 1:1 — see note at top)
class Circle {}
class Batch {
  run(items: unknown[]) {
    try { this.go(); }
    catch (e) {
      return items.filter((e) => e instanceof Circle);
    }
  }
  go() {}
}
`;
    expect(await ocp(src)).toHaveLength(1);
  });

  it('still flags a class that narrows a caught error AND type-switches elsewhere', async () => {
    const src = `import { ContextualError } from './errors.js';
class Circle {}
class Mixed {
  a() {
    try { this.b(0); } catch (e) { if (e instanceof ContextualError) throw e; }
  }
  b(shape: unknown) { return shape instanceof Circle ? 1 : 0; }
}
`;
    const f = await ocp(src);
    expect(f).toHaveLength(1);
    expect(f[0].symbol).toBe('Mixed');
  });
});
