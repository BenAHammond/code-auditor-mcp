/**
 * raw-element: a wrapper whose file exports it as a wrapped default
 * (`export default memo(Button)`, `forwardRef(function Button …)`, an HOC)
 * beside other components. No default binding names it, so a default import
 * counts toward the component its tag names, not toward nothing; an unused
 * same-named rival (docs/Button.tsx) must not become the wrapper.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

type Violation = { rule?: string; file: string; message: string };

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** ui/Button.tsx with `defaultLine`, an unused docs/Button.tsx, five default importers and six raw buttons. */
async function rawButtons(defaultLine: string, button: string): Promise<Violation[]> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-wrapped-default-')));
  dirs.push(dir);
  const files: Record<string, string> = {
    'package.json': '{"name":"w","type":"module","dependencies":{"react":"*"}}\n',
    'src/ui/Button.tsx': `import { memo, forwardRef } from 'react';\n\n/** The button. */\n${button}\n/** A group. */\nexport function ButtonGroup() {\n  return <div />;\n}\n\n${defaultLine}\n`,
    'src/docs/Button.tsx': '/** A docs button. */\nexport function Button() {\n  return <button className="doc" />;\n}\n',
    ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`src/Page${i}.tsx`, `import Button from './ui/Button';\n\n/** Page ${i}. */\nexport function Page${i}() {\n  return <Button />;\n}\n`])),
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`src/Raw${i}.tsx`, `/** Raw ${i}. */\nexport function Raw${i}() {\n  return <button type="button">${i}</button>;\n}\n`])),
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  const out = path.join(dir, 'out');
  await auditJson(dir, out, { XDG_CACHE_HOME: path.join(dir, 'cache'), CODE_AUDITOR_DATA_DIR: path.join(dir, 'data') });
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  return (Object.values(report.analyzerResults) as Array<{ violations?: Violation[] }>)
    .flatMap((r) => r.violations ?? [])
    .filter((v) => v.rule === 'raw-element');
}

describe('raw-element with a wrapped default export beside other components', () => {
  const BUTTON = 'export function Button() {\n  return <button className="ui" />;\n}\n';
  it.each([
    ['memo', 'export default memo(Button);', BUTTON],
    ['an HOC', 'export default withTheme(Button);\n\nfunction withTheme<T>(c: T): T {\n  return c;\n}', BUTTON],
    ['forwardRef(function Button …)', 'export default forwardRef(function Button() {\n  return <button className="ui" />;\n});', ''],
  ])('names ui/Button.tsx through %s', async (_label, defaultLine, button) => {
    // Six raw buttons and the unused docs Button's own.
    const found = await rawButtons(defaultLine, button);
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('ui/Button.tsx, rendered in 5 files'))).toBe(true);
  }, 120_000);
});
