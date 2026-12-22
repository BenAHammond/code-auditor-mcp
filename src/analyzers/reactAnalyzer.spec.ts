/**
 * Honesty guards for the react analyzer's accessibility + performance rules.
 *
 * Each case proves the rule fires on the true positive and does NOT fire on the
 * near-miss negative. The near-misses are the specific proxies the old checks
 * matched on: `context.includes('alt=')` hiding a second unlabeled <img>, and a
 * `=>` + `onClick={` substring matching identifier handlers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { scanFile } from '../componentScanner.js';
import type { ComponentMetadata, ComponentScanResult } from '../types.js';
import { analyzeComponent, DEFAULT_REACT_CONFIG } from './reactAnalyzer.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tmpDir: string;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  tmpDir = await mkdtemp(join(tmpdir(), 'ca-react-'));
}, 30_000);

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

async function analyze(source: string): Promise<ReturnType<typeof analyzeComponent>> {
  const filePath = join(tmpDir, `cmp-${Math.random().toString(36).slice(2)}.tsx`);
  await writeFile(filePath, source, 'utf-8');
  const result: ComponentScanResult = await scanFile(filePath);
  const component = result.components.find((c: ComponentMetadata) => c.name !== 'AnonymousComponent')!;
  expect(component, 'expected a detected component').toBeTruthy();
  return analyzeComponent(component, DEFAULT_REACT_CONFIG, result);
}

function byRule(violations: ReturnType<typeof analyzeComponent>, rule: string) {
  return violations.filter((v) => v.rule === rule);
}

describe('react accessibility — <img> alt', () => {
  it('flags an <img> without alt (true positive)', async () => {
    const violations = await analyze(
      `export function Photo() {\n  return <img src="x.png" />;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.length).toBeGreaterThanOrEqual(1);
    expect(a11y.some((v) => v.message?.includes('alt'))).toBe(true);
  });

  it('does NOT flag an <img> with alt (near-miss)', async () => {
    const violations = await analyze(
      `export function Photo() {\n  return <img src="x.png" alt="a description" />;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.filter((v) => v.message?.includes('alt')).length).toBe(0);
  });

  it('flags when one of two <img>s lacks alt (old proxy suppressed this)', async () => {
    const violations = await analyze(
      `export function Gallery() {\n  return <div><img src="a.png" alt="a" /><img src="b.png" /></div>;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.some((v) => v.message?.includes('alt'))).toBe(true);
  });
});

describe('react accessibility — onClick on non-interactive element', () => {
  it('flags onClick on a <div> (true positive)', async () => {
    const violations = await analyze(
      `export function Card() {\n  return <div onClick={() => go()} />;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.some((v) => v.message?.includes('<div>'))).toBe(true);
  });

  it('does NOT flag onClick when it sits on a <button> (near-miss)', async () => {
    const violations = await analyze(
      `export function Card() {\n  return <div>text <button onClick={() => go()}>go</button></div>;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.filter((v) => v.message?.includes('cannot operate')).length).toBe(0);
  });
});

describe('react accessibility — clickable static elements (eslint-plugin-jsx-a11y)', () => {
  const clickable = (violations: ReturnType<typeof analyzeComponent>) =>
    byRule(violations, 'accessibility').filter((v) => v.message?.includes('cannot operate'));

  it('does not report a <div onClick> with role="button", tabIndex and onKeyDown', async () => {
    expect(clickable(await analyze(
      `export function Row({ f, k }: any) {\n  return <div onClick={f} role="button" tabIndex={0} onKeyDown={k}>x</div>;\n}\n`,
    ))).toHaveLength(0);
  });

  it('reports a bare <div onClick> at its line and names all three missing pieces', async () => {
    const found = clickable(await analyze(
      `export function Row({ f }: any) {\n  return (\n    <div onClick={f}>x</div>\n  );\n}\n`,
    ));
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(3);
    expect(found[0].message).toContain('role="button"');
    expect(found[0].message).toContain('onKeyDown');
    expect(found[0].message).toContain('tabIndex={0}');
  });

  it('names only what is missing, and treats a non-widget role as no role', async () => {
    const found = clickable(await analyze(
      `export function Row({ f }: any) {\n  return <span onClick={f} role="presentation" tabIndex={0}>x</span>;\n}\n`,
    ));
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('role="button"');
    expect(found[0].message).toContain('onKeyDown');
    expect(found[0].message).not.toContain('tabIndex');
  });

  it('reports every offending element, each at its own line', async () => {
    const found = clickable(await analyze(
      `export function Two({ f, g }: any) {\n  return (\n    <div>\n      <div onClick={f}>a</div>\n      <div onClick={g}>b</div>\n    </div>\n  );\n}\n`,
    ));
    expect(found.map((v) => v.line)).toEqual([4, 5]);
  });
});

describe('react performance — inline function props reach only memo-wrapped receivers', () => {
  /** The performance findings for a set of files, through the real react slice. */
  async function perf(files: Record<string, string>) {
    const { runReactComponentsSlice } = await import('../phase/runner.js');
    const found = await runReactComponentsSlice(Object.entries(files).map(([path, content]) => ({ path, content })), { checkUnnecessaryRerenders: true });
    return found.filter((f) => f.ruleId === 'performance' && /inline function/.test(f.message));
  }
  const INLINE_PICK = 'onSelect={() => pick(id)}';
  const LIST = (attr: string) => `import { Row } from './Row';\nexport function List({ id, pick }) {\n  return <Row ${attr} />;\n}\n`;

  it('does NOT report an inline handler passed to a plain function component', async () => {
    expect(await perf({
      '/app/Row.tsx': 'export function Row({ onSelect }) {\n  return <div onClick={onSelect}>row</div>;\n}\n',
      '/app/List.tsx': LIST(INLINE_PICK),
    })).toEqual([]);
  });

  it('reports an inline handler passed to a memo-wrapped component, saying why', async () => {
    const found = await perf({
      '/app/Row.tsx': "import { memo } from 'react';\nexport const Row = memo(function Row({ onSelect }) {\n  return <div onClick={onSelect}>row</div>;\n});\n",
      '/app/List.tsx': LIST(INLINE_PICK),
    });
    expect(found).toHaveLength(1);
    expect(found[0].file).toBe('/app/List.tsx');
    expect(found[0].line).toBe(3);
    expect(found[0].message).toBe("'Row' is wrapped in memo, but 'List' passes it an inline function as onSelect: a new function on every render, so the memo never skips a render");
    expect(found[0].suggestion).toContain('useCallback');
  });

  it('reports an inline handler passed to a memo binding of a differently named component', async () => {
    const found = await perf({
      '/app/Row.tsx': "import { memo } from 'react';\nfunction RowInner({ onSelect }) {\n  return <div onClick={onSelect}>row</div>;\n}\nexport const Row = memo(RowInner);\n",
      '/app/List.tsx': LIST(INLINE_PICK),
    });
    expect(found.map((f) => [f.file, f.line])).toEqual([['/app/List.tsx', 3]]);
  });

  it('does NOT report an identifier handler passed to a memo-wrapped component', async () => {
    expect(await perf({
      '/app/Row.tsx': "import { memo } from 'react';\nexport const Row = memo(function Row({ onSelect }) {\n  return <div onClick={onSelect}>row</div>;\n});\n",
      '/app/List.tsx': LIST('onSelect={pick}'),
    })).toEqual([]);
  });

  it('does NOT report an inline handler on an intrinsic element', async () => {
    expect(await perf({
      '/app/Save.tsx': 'export function Save({ save }) {\n  return <button onClick={() => save()}>save</button>;\n}\n',
    })).toEqual([]);
  });
});

describe('react — comment-as-markup (JSX in comments never fires)', () => {
  it('does NOT flag a line-commented <img> without alt', async () => {
    const violations = await analyze(
      `export function Photo() {\n  // <img src="x.png" />\n  return <span>ok</span>;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.filter((v) => v.message?.includes('alt')).length).toBe(0);
  });

  it('does NOT flag a block-commented <div onClick={...}>', async () => {
    const violations = await analyze(
      `export function Card() {\n  /* <div onClick={() => go()}>x</div> */\n  return <span>ok</span>;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.filter((v) => v.message?.includes('cannot operate')).length).toBe(0);
  });

  it('does NOT flag an <img> inside a JSX comment {/* ... */}', async () => {
    const violations = await analyze(
      `export function Photo() {\n  return <div>{/* <img src="x.png" /> */}<span>ok</span></div>;\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    expect(a11y.filter((v) => v.message?.includes('alt')).length).toBe(0);
  });

  it('does NOT flag a commented-out inline onClick handler', async () => {
    const violations = await analyze(
      `export function Card() {\n  // <Button onClick={() => go()} />\n  return <span>ok</span>;\n}\n`,
    );
    const perf = byRule(violations, 'performance');
    expect(perf.filter((v) => v.message?.includes('inline function')).length).toBe(0);
  });
});

describe('react — per-element line anchoring', () => {
  it('anchors the <img> alt finding to the element line, not the declaration', async () => {
    const violations = await analyze(
      `export function Gallery() {\n  return (\n    <div>\n      <img src="x.png" />\n    </div>\n  );\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    const imgFinding = a11y.find((v) => v.message?.includes('alt'));
    expect(imgFinding).toBeTruthy();
    expect(imgFinding!.line).toBe(4);
  });

  it('anchors the onClick-on-div finding to the element line', async () => {
    const violations = await analyze(
      `export function Card() {\n  return (\n    <div onClick={() => go()}>x</div>\n  );\n}\n`,
    );
    const a11y = byRule(violations, 'accessibility');
    const divFinding = a11y.find((v) => v.message?.includes('cannot operate'));
    expect(divFinding).toBeTruthy();
    expect(divFinding!.line).toBe(3);
  });

  it('anchors the inline-function-prop finding to the onClick attribute line', async () => {
    const { runReactComponentsSlice } = await import('../phase/runner.js');
    const found = await runReactComponentsSlice([
      { path: '/app/Button.tsx', content: "import { memo } from 'react';\nexport const Button = memo(function Button({ onClick }) {\n  return <button onClick={onClick}>go</button>;\n});\n" },
      { path: '/app/Card.tsx', content: `export function Card() {\n  return (\n    <Button\n      onClick={() => go()}\n    />\n  );\n}\n` },
    ], { checkUnnecessaryRerenders: true });
    const inlineFinding = found.find((f) => f.ruleId === 'performance' && /inline function/.test(f.message));
    expect(inlineFinding?.line).toBe(4);
  });
});
