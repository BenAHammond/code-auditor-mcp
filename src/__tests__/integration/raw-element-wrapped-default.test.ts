/**
 * raw-element: a wrapper whose file exports it as a wrapped default
 * (`export default memo(Button)`, `forwardRef(function Button …)`, an HOC)
 * beside other components, renamed (`export { Button as KitButton }`) or
 * re-exported through a barrel. A default import counts toward the component
 * the default wraps, and a default that wraps none is no component's; an
 * unused same-named rival (docs/Button.tsx) must not become the wrapper.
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

/** Write `files` into a fresh project and return its raw-element findings. */
async function rawElementFindings(files: Record<string, string>): Promise<Violation[]> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-wrapped-default-')));
  dirs.push(dir);
  for (const [rel, content] of Object.entries({ 'package.json': '{"name":"w","type":"module","dependencies":{"react":"*"}}\n', ...files })) {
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

/** Six components rendering a raw `<button>`. */
const RAW_BUTTONS = Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`src/Raw${i}.tsx`, `/** Raw ${i}. */\nexport function Raw${i}() {\n  return <button type="button">${i}</button>;\n}\n`]));

/** ui/Button.tsx with `defaultLine`, an unused docs/Button.tsx, five default importers and six raw buttons. */
async function rawButtons(defaultLine: string, button: string, local = 'Button'): Promise<Violation[]> {
  return rawElementFindings({
    'src/ui/Button.tsx': `import { memo, forwardRef } from 'react';\n\n/** The button. */\n${button}\n/** A group. */\nexport function ButtonGroup() {\n  return <div />;\n}\n\n${defaultLine}\n`,
    'src/docs/Button.tsx': '/** A docs button. */\nexport function Button() {\n  return <button className="doc" />;\n}\n',
    ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`src/Page${i}.tsx`, `import ${local} from './ui/Button';\n\n/** Page ${i}. */\nexport function Page${i}() {\n  return <${local} />;\n}\n`])),
    ...RAW_BUTTONS,
  });
}

describe('raw-element with a wrapped default export beside other components', () => {
  const BUTTON = 'export function Button() {\n  return <button className="ui" />;\n}\n';
  it.each([
    ['memo', 'export default memo(Button);', BUTTON],
    ['an HOC', 'export default withTheme(Button);\n\nfunction withTheme<T>(c: T): T {\n  return c;\n}', BUTTON],
    ['forwardRef(function Button …)', 'export default forwardRef(function Button() {\n  return <button className="ui" />;\n});', ''],
    // styled-components and emotion wrap through the callee call (the template or the style object is the
    // outer argument); the importers call it StyledButton, so only the recorded binding can name Button.
    ['styled(Button)`…`', 'declare const styled: any;\nexport default styled(Button)`color: red;`;', BUTTON, 'StyledButton'],
    ['styled(Button)({ … })', "declare const styled: any;\nexport default styled(Button)({ color: 'red' });", BUTTON, 'StyledButton'],
    // The component is not always the first argument: of the candidates, the one that is a component.
    ['styled(Button)(styles)', "declare const styled: any;\nconst styles = { color: 'red' };\nexport default styled(Button)(styles);", BUTTON, 'StyledButton'],
    ['withTheme(theme, Button)', 'declare const withTheme: any;\nconst theme = {};\nexport default withTheme(theme, Button);', BUTTON, 'ThemedButton'],
    // A style callback is no candidate: it renders nothing.
    ['styled(Button)(p => ({ … }))', "declare const styled: any;\nexport default styled(Button)((p: unknown) => ({ color: 'red' }));", BUTTON, 'StyledButton'],
    ['styled(Button).attrs({})`…`', 'declare const styled: any;\nexport default styled(Button).attrs({})`color: red;`;', BUTTON, 'StyledButton'],
    ['x = Button', 'let x: unknown;\nexport default x = Button;', BUTTON],
    // A Button the module exports only as its default is still the module's exported Button.
    ['memo of a Button not exported by name', 'export default memo(Button);', 'function Button() {\n  return <button className="ui" />;\n}\n'],
  ])('names ui/Button.tsx through %s', async (_label, defaultLine, button, local?: string) => {
    // Six raw buttons and the unused docs Button's own.
    const found = await rawButtons(defaultLine, button, local);
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('ui/Button.tsx, rendered in 5 files'))).toBe(true);
  }, 120_000);
});

describe('raw-element when a file\'s default is a different component from its Button', () => {
  // ui/Button.tsx exports an unused Button and a LinkButton; its default is LinkButton (or anonymous).
  // Three files import that default and call it Button: those renders are not ui's Button's, so
  // kit/Button (imported by name in two files) is the wrapper, not tied with ui's.
  it.each([
    ['memo(LinkButton)', 'export default memo(LinkButton);'],
    ['an anonymous arrow', 'export default () => <a href="#" />;'],
    ['memo(() => …)', 'export default memo(() => <a href="#" />);'],
    ['forwardRef((props, ref) => …)', "import { forwardRef } from 'react';\nexport default forwardRef((props, ref) => <a href=\"#\" />);"],
    // The wrapped component is the local LinkButton, though the exported Button is a later candidate.
    ['withLoading(LinkButton, Button) with LinkButton local', 'declare const withLoading: any;\nexport default withLoading(LocalLink, Button);'],
    ['withLayout(Button)(LinkButton) with LinkButton local', 'declare const withLayout: any;\nexport default withLayout(Button)(LocalLink);'],
    // An anonymous component wrapped first is the default, not the Button after it.
    ['withFallback(() => <a/>, Button)', 'declare const withFallback: any;\nexport default withFallback(() => <a href="#" />, Button);'],
    // A default that is no component (nothing names it) is still a default, not Button's.
    ['styled.button`…`', 'declare const styled: any;\nexport default styled.button`color: red;`;'],
    ['a member (Kit.Link)', 'declare const Kit: any;\nexport default Kit.Link;'],
    ['new Store(Button)', 'declare const Store: any;\nexport default new Store(Button);'],
  ])('names kit/Button.tsx when the default is %s', async (_label, defaultLine) => {
    const found = await rawElementFindings({
      'src/kit/Button.tsx': '/** The kit button. */\nexport function Button() {\n  return <button className="kit" />;\n}\n',
      'src/ui/Button.tsx': `import { memo } from 'react';\n\n/** Unused. */\nexport function Button() {\n  return <button className="ui" />;\n}\n\n/** A link styled as a button. */\nexport function LinkButton() {\n  return <a href="#" />;\n}\n\n/** A local link, not exported. */\nfunction LocalLink() {\n  return <a href="#" />;\n}\n\n${defaultLine}\n`,
      ...Object.fromEntries([1, 2].map((i) => [`src/Kit${i}.tsx`, `import { Button } from './kit/Button';\n\n/** Kit ${i}. */\nexport function Kit${i}() {\n  return <Button />;\n}\n`])),
      ...Object.fromEntries([1, 2, 3].map((i) => [`src/Link${i}.tsx`, `import Button from './ui/Button';\n\n/** Link ${i}. */\nexport function Link${i}() {\n  return <Button />;\n}\n`])),
      ...RAW_BUTTONS,
    });
    // Six raw buttons and ui's unused Button's own.
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('kit/Button.tsx, rendered in 2 files'))).toBe(true);
  }, 120_000);
});

describe('raw-element through a renamed export or an import-then-export barrel', () => {
  // ui's Button is reached only under another name or through ui/index.ts; docs' is never imported.
  const UI = '/** The button. */\nexport function Button() {\n  return <button className="ui" />;\n}\n';
  it.each([
    ['a same-file rename', { 'src/ui/Button.tsx': '/** The button. */\nfunction Button() {\n  return <button className="ui" />;\n}\n\nexport { Button as KitButton };\n' }, "import { KitButton as Button } from './ui/Button';"],
    ['an import-then-export barrel', { 'src/ui/Button.tsx': UI, 'src/ui/index.ts': "import { Button } from './Button';\n\nexport { Button };\n" }, "import { Button } from './ui';"],
    ['an import-then-export-default barrel', { 'src/ui/Button.tsx': `${UI}\nexport default Button;\n`, 'src/ui/index.ts': "import Button from './Button';\n\nexport default Button;\n" }, "import Button from './ui';"],
  ])('names ui/Button.tsx through %s', async (_label, ui: Record<string, string>, importLine) => {
    const found = await rawElementFindings({
      ...ui,
      'src/docs/Button.tsx': '/** A docs button. */\nexport function Button() {\n  return <button className="doc" />;\n}\n',
      ...Object.fromEntries([1, 2, 3].map((i) => [`src/Page${i}.tsx`, `${importLine}\n\n/** Page ${i}. */\nexport function Page${i}() {\n  return <Button />;\n}\n`])),
      ...RAW_BUTTONS,
    });
    // Six raw buttons and the unused docs Button's own.
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('ui/Button.tsx, rendered in 3 files'))).toBe(true);
  }, 120_000);
});

it('raw-element counts a renamed export\'s renders under the importers\' name with no rival', async () => {
  // Every render is `<KitButton />`: none carries the tag Button, so only the resolved imports count.
  const found = await rawElementFindings({
    'src/ui/Button.tsx': '/** The button. */\nfunction Button() {\n  return <button className="ui" />;\n}\n\nexport { Button as KitButton };\n',
    ...Object.fromEntries([1, 2, 3].map((i) => [`src/Page${i}.tsx`, `import { KitButton } from './ui/Button';\n\n/** Page ${i}. */\nexport function Page${i}() {\n  return <KitButton />;\n}\n`])),
    ...RAW_BUTTONS,
  });
  expect(found).toHaveLength(6);
  expect(found.every((v) => v.message.includes('ui/Button.tsx, rendered in 3 files'))).toBe(true);
}, 120_000);

describe('raw-element through barrels that cycle, collide or wrap an imported component', () => {
  const button = (cls: string) => `/** The button. */\nexport function Button() {\n  return <button className="${cls}" />;\n}\n`;
  // The pages sort after src/a/, so a barrel there is built before any page asks for it.
  const users = (importLine: string) => Object.fromEntries([1, 2, 3].map((i) => [`src/pages/Page${i}.tsx`, `${importLine.replace("'./", "'../")}\n\n/** Page ${i}. */\nexport function Page${i}() {\n  return <Button />;\n}\n`]));
  const DOCS = { 'src/docs/Button.tsx': button('doc') };
  const KIT_IMPORT = "import { Button } from './kit';";

  // Two barrels `export *` from each other; Button is declared under one and imported through the
  // other. Either barrel may be reached first: the answer must not depend on which.
  it.each([
    ['the importing barrel sorts first', 'a', 'z'],
    ['the declaring barrel sorts first', 'z', 'a'],
  ])('follows an export * cycle when %s', async (_label, via, home) => {
    const found = await rawElementFindings({
      [`src/${home}/Button.tsx`]: button('ui'),
      [`src/${home}/index.ts`]: `export * from './Button';\nexport * from '../${via}';\n`,
      [`src/${via}/Card.tsx`]: '/** A card. */\nexport function Card() {\n  return <div />;\n}\n',
      [`src/${via}/index.ts`]: `export * from './Card';\nexport * from '../${home}';\n`,
      ...DOCS,
      ...users(`import { Button } from './${via}';`),
      ...RAW_BUTTONS,
    });
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes(`${home}/Button.tsx, rendered in 3 files`))).toBe(true);
  }, 120_000);

  // a ⇄ p, and q reads p: built from a, p is provisional while q reads it, so q must not be
  // finished without a's names either.
  it('follows a three-barrel export * cycle read through a barrel outside the first one built', async () => {
    const found = await rawElementFindings({
      'src/a/Button.tsx': button('ui'),
      'src/a/index.ts': "export * from '../p';\nexport * from '../q';\nexport * from './Button';\n",
      'src/p/index.ts': "export * from '../a';\n",
      'src/q/index.ts': "export * from '../p';\n",
      ...DOCS,
      ...users("import { Button } from './q';"),
      ...RAW_BUTTONS,
    });
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('a/Button.tsx, rendered in 3 files'))).toBe(true);
  }, 120_000);

  // a → b ⇄ p, a → d → p: b pops provisional before a builds d at b's old depth, so what was
  // provisional on b must carry b's own reach, not a depth number d is about to reuse.
  it('follows a four-barrel export * cycle whose stack depths are reused', async () => {
    const found = await rawElementFindings({
      'src/a/index.ts': "export * from '../b';\nexport * from '../d';\n",
      'src/b/Button.tsx': button('ui'),
      'src/b/index.ts': "export * from '../p';\nexport * from '../a';\nexport * from './Button';\n",
      'src/p/index.ts': "export * from '../b';\n",
      'src/d/index.ts': "export * from '../p';\n",
      ...DOCS,
      ...users("import { Button } from './d';"),
      ...RAW_BUTTONS,
    });
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('b/Button.tsx, rendered in 3 files'))).toBe(true);
  }, 120_000);

  // kit renames a name it gets back through compat's `export *` of kit: the barrel sorting first
  // used to be finalized without the rename (0 findings), the other order found 7.
  it.each([
    ['the renaming barrel sorts first', 'src/akit', 'src/zcompat'],
    ['the cycling barrel sorts first', 'src/zkit', 'src/acompat'],
  ])('follows a rename that comes back through a cycle: %s', async (_label, kit, compat) => {
    const k = kit.slice(4), c = compat.slice(4);
    const found = await rawElementFindings({
      [`${kit}/Button.tsx`]: button('ui'),
      [`${kit}/index.ts`]: `export { Button as KitButton } from '../${c}';\nexport * from './Button';\n`,
      [`${compat}/index.ts`]: `export * from '../${k}';\n`,
      ...DOCS,
      'src/pages/a.tsx': `import { KitButton } from '../${k}';\nexport const A = () => <KitButton />;\n`,
      'src/pages/b.tsx': `import { KitButton } from '../${c}';\nexport const B = () => <KitButton />;\n`,
      'src/pages/c.tsx': `import { KitButton } from '../${c}';\nexport const C = () => <KitButton />;\n`,
      ...RAW_BUTTONS,
    });
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('Button.tsx, rendered in 3 files'))).toBe(true);
  }, 120_000);

  // ECMAScript: an explicit `export { X } from` answers for X even when its target lacks it; an
  // `export *` beside it does not step in (in a real module graph that import is a SyntaxError).
  it('does not let export * answer for a name an explicit re-export fails to find', async () => {
    const found = await rawElementFindings({
      'src/kit/Button.tsx': button('ui'),
      'src/kit/Other.tsx': '/** Other. */\nexport function Other() {\n  return null;\n}\n',
      'src/kit/index.ts': "export { Button } from './Other';\nexport * from './Button';\n",
      ...DOCS,
      ...users(KIT_IMPORT),
      ...RAW_BUTTONS,
    });
    expect(found.some((v) => v.message.includes('kit/Button.tsx, rendered in 3 files'))).toBe(false);
  }, 120_000);

  // A barrel's default that resolves to nothing (its import names what the module lacks) credits
  // no component: not the barrel's one other exported component, PrimaryButton.
  it('credits a default that resolves to nothing to no component', async () => {
    const found = await rawElementFindings({
      'src/kit/Base.tsx': '/** Other. */\nexport function Other() {\n  return null;\n}\n',
      'src/kit/index.tsx': `import { Base } from './Base';\nexport default Base;\n${button('ui').replace('Button', 'PrimaryButton')}`,
      // Named apart from every component, so only attribution could credit PrimaryButton with these renders.
      ...Object.fromEntries([1, 2, 3].map((i) => [`src/pages/Page${i}.tsx`, `import Thing from '../kit';\n\n/** Page ${i}. */\nexport function Page${i}() {\n  return <Thing />;\n}\n`])),
      ...RAW_BUTTONS,
    });
    expect(found.some((v) => v.message.includes('kit/index.tsx'))).toBe(false);
  }, 120_000);

  // An explicit re-export from a package answers for its name: an `export *` beside it does not.
  it('leaves a name re-exported from a package to the package', async () => {
    const found = await rawElementFindings({
      'src/ui/Button.tsx': button('ui'),
      'src/kit/index.ts': "export { Button } from '@mui/material';\nexport * from '../ui/Button';\n",
      ...DOCS,
      ...users(KIT_IMPORT),
      ...RAW_BUTTONS,
    });
    expect(found.some((v) => v.message.includes('ui/Button.tsx, rendered in 3 files'))).toBe(false);
  }, 120_000);

  it('treats a name two export * provide as ambiguous: it reaches neither', async () => {
    const found = await rawElementFindings({
      'src/a/Button.tsx': button('a'),
      'src/b/Button.tsx': button('b'),
      'src/kit/index.ts': "export * from '../a/Button';\nexport * from '../b/Button';\n",
      ...users(KIT_IMPORT),
      ...RAW_BUTTONS,
    });
    expect(found).toEqual([]);
  }, 120_000);

  it('does not export a default-only component by name through export *', async () => {
    const found = await rawElementFindings({
      'src/a/Button.tsx': '/** A default button. */\nexport default function Button() {\n  return <button className="a" />;\n}\n',
      'src/b/Button.tsx': button('b'),
      'src/kit/index.ts': "export * from '../a/Button';\nexport * from '../b/Button';\n",
      ...users(KIT_IMPORT),
      ...RAW_BUTTONS,
    });
    // Six raw buttons and a/Button's own.
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('b/Button.tsx, rendered in 3 files'))).toBe(true);
  }, 120_000);

  it('follows a wrapped default to the component it imports, past an inline fallback', async () => {
    const found = await rawElementFindings({
      'src/ui/Button.tsx': button('ui'),
      'src/ui/Suspended.tsx': "import { Button } from './Button';\n\ndeclare const withSuspense: any;\nexport default withSuspense(Button, () => <i />);\n",
      ...DOCS,
      ...users("import Button from './ui/Suspended';"),
      ...RAW_BUTTONS,
    });
    expect(found).toHaveLength(7);
    expect(found.every((v) => v.message.includes('ui/Button.tsx, rendered in 3 files'))).toBe(true);
  }, 120_000);
});
