/**
 * React component cases. missing-props: a props parameter typed `any` (or a
 * component type over `any`) validates nothing, so it is reported like an
 * untyped one. no-error-boundary: the finding is anchored at the app's root,
 * the unrendered component that renders the most of the project's components,
 * not at a leaf page that merely holds the most `<div>`s. raw-element: a
 * wrapper exported through a clause counts, and stands in for text inputs only.
 */
import type { CaseSamples } from './types.js';

/** `n` widget files, each one exported component. */
const widgets = (n: number): Record<string, string> => Object.fromEntries(
  Array.from({ length: n }, (_, i) => [`Widget${i}.tsx`, `/** Widget${i} panel. */\nexport function Widget${i}() {\n  return <section>Widget${i}</section>;\n}\n`]),
);

const APP = `/** Application root. */
import { createRoot } from 'react-dom/client';
${Array.from({ length: 11 }, (_, i) => `import { Widget${i} } from './Widget${i}';`).join('\n')}
export function App() {
  return <main>${Array.from({ length: 11 }, (_, i) => `<Widget${i} />`).join('')}</main>;
}
createRoot(document.getElementById('root')!).render(<App />);
`;

/** A page no component renders (a router mounts it), holding more kinds of element than App renders. */
const TAGS = ['header', 'nav', 'h1', 'h2', 'p', 'span', 'strong', 'em', 'figure', 'figcaption', 'ul', 'li',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'footer', 'small'];
const GALLERY = `/** The photo gallery page. */
export function Gallery() {
  return (
    <div>
${TAGS.map((t) => `      <${t}>${t}</${t}>`).join('\n')}
    </div>
  );
}
`;

/** Imports and renders of widgets `from`..`to - 1`. */
const renders = (from: number, to: number): { imports: string; jsx: string } => {
  const ids = Array.from({ length: to - from }, (_, i) => from + i);
  return { imports: ids.map((i) => `import { Widget${i} } from './Widget${i}';`).join('\n'), jsx: ids.map((i) => `<Widget${i} />`).join('') };
};

/** Two unrendered roots, each rendering five widgets: Shell holds more kinds of element than Kiosk. */
const SHELL = `/** The full shell. */
${renders(0, 5).imports}
export function Shell() {
  return (
    <main>
${TAGS.slice(0, 8).map((t) => `      <${t}>${t}</${t}>`).join('\n')}
      ${renders(0, 5).jsx}
    </main>
  );
}
`;
const KIOSK = `/** The kiosk view. */
${renders(5, 10).imports}
export function Kiosk() {
  return <div>${renders(5, 10).jsx}</div>;
}
`;

/** A text-field wrapper exported through a clause (`export { Input }`), as shadcn writes it, used in two files. */
const INPUT_KIT = {
  'ui/input.tsx': '/** A text field. */\nfunction Input(props: { value?: string }) {\n  return <input className="field" {...props} />;\n}\n\nexport { Input };\n',
  'Search.tsx': "import { Input } from './ui/input';\n\n/** Search box. */\nexport function Search() {\n  return <Input value=\"q\" />;\n}\n",
  'Login.tsx': "import { Input } from './ui/input';\n\n/** Login form. */\nexport function Login() {\n  return <Input value=\"name\" />;\n}\n",
  // Re-exports the kit's Input beside a private helper of the same name: the
  // re-export names the other module's Input, so the helper stays private.
  'forms.tsx': "/** A read-only value. */\nfunction Input(props: { value?: string }) {\n  return <span>{props.value}</span>;\n}\n\nexport { Input } from './ui/input';\nexport const shown = Input;\n",
};

/** Two exported Buttons: a/Button.tsx nothing renders, and shadcn-style ui/button.tsx, rendered through a relative and an alias import. */
const TWO_BUTTONS = {
  'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@ui/*": ["./ui/*"] } } }\n',
  'a/Button.tsx': '/** A legacy button. */\nexport function Button() {\n  return <button className="old" />;\n}\n',
  // shadcn's form: the tag is held in a local, `button` unless asChild.
  'ui/button.tsx': '/** A button. */\nfunction Button(props: { label?: string; asChild?: boolean }) {\n  const Comp = props.asChild ? Slot : ("button" as const);\n  return <Comp className="btn">{props.label}</Comp>;\n}\n\ndeclare const Slot: (p: object) => null;\nexport { Button };\n',
  'Toolbar.tsx': "import { Button } from './ui/button';\n\n/** Toolbar. */\nexport function Toolbar() {\n  return <Button label=\"save\" />;\n}\n",
  'Menu.tsx': "import { Button } from '@ui/button';\n\n/** Menu. */\nexport function Menu() {\n  return <Button label=\"open\" />;\n}\n",
  // A string in the condition is no tag: Pick renders the wrapper or a link, never a raw button.
  'Pick.tsx': "import { Button } from './ui/button';\n\ndeclare const Link: (p: object) => null;\n\n/** Picks a control. */\nexport function Pick({ kind }: { kind: string }) {\n  const Comp = kind === \"button\" ? Button : Link;\n  return <Comp />;\n}\n",
};

/** ui/TextArea.tsx reached only through a barrel (once renamed), beside an unused clause-exported docs/TextArea.tsx. */
const BARREL_TEXTAREAS = {
  'ui/TextArea.tsx': '/** A text area. */\nexport function TextArea() {\n  return <textarea className="ta" />;\n}\n',
  // A renamed re-export of the docs one first: importers of `TextArea` still reach ui/TextArea.
  'ui/index.ts': "export { TextArea as LegacyTextArea } from '../docs/TextArea';\nexport { TextArea } from './TextArea';\n",
  'docs/TextArea.tsx': '/** A docs text area. */\nfunction TextArea() {\n  return <textarea className="doc" />;\n}\n\nexport { TextArea };\n',
  'Note.tsx': "import { TextArea as Box } from './ui';\n\n/** A note. */\nexport function Note() {\n  return <Box />;\n}\n",
  'Bio.tsx': "import { TextArea } from './ui';\n\n/** A bio. */\nexport function Bio() {\n  return <TextArea />;\n}\n",
};

/** ui/Table.tsx's default Table (beside a TableRow) imported by default in two files and through a renaming barrel in a third, and a docs rival. */
const DEFAULT_TABLES = {
  'ui/Table.tsx': '/** A table. */\nexport default function Table() {\n  return <table className="t" />;\n}\n\n/** A row. */\nexport function TableRow() {\n  return <tr />;\n}\n',
  'docs/Table.tsx': '/** A docs table. */\nexport function Table() {\n  return <table className="doc" />;\n}\n',
  // A barrel renames the default: its importer still counts toward Table.
  'ui/tables.ts': "export { default as DataTable } from './Table';\n",
  'Ledger.tsx': "import { DataTable } from './ui/tables';\n\n/** A ledger. */\nexport function Ledger() {\n  return <DataTable />;\n}\n",
  ...Object.fromEntries(['Prices', 'Stock'].map((n) => [`${n}.tsx`, `import Table from './ui/Table';\n\n/** ${n}. */\nexport function ${n}() {\n  return <Table />;\n}\n`])),
};

/** Two exported Selects, each rendered in two files (one only under a barrel's new name): which one a raw `<select>` should be is unknown. */
const TWO_SELECTS = {
  ...Object.fromEntries(['x', 'y'].map((k) => [`${k}/Select.tsx`, `/** A ${k} select. */\nexport function Select() {\n  return <select className="${k}" />;\n}\n`])),
  // x's Select is reached only as LegacySelect through a renaming barrel; it still ties with y's.
  'barrel/index.ts': "export { Select as LegacySelect } from '../x/Select';\nexport { Select } from '../y/Select';\n",
  ...Object.fromEntries([1, 2].flatMap((i) => [
    [`barrel/OldUse${i}.tsx`, `import { LegacySelect } from './index';\n\n/** Uses the old one. */\nexport function OldUse${i}() {\n  return <LegacySelect />;\n}\n`],
    [`barrel/NewUse${i}.tsx`, `import { Select } from './index';\n\n/** Uses the new one. */\nexport function NewUse${i}() {\n  return <Select />;\n}\n`],
  ])),
};

/** React cases by rule ID. */
export const REACT_CASES: CaseSamples = {
  'raw-element': {
    invalid: [
      // Five raw text inputs (the rule's floor) and a checkbox: the checkbox is no text field's to stand in for.
      { name: 'raw text inputs where the project has a clause-exported Input, not the checkbox', path: 'Fields.tsx', count: 5, mentions: ['`Input`'], files: INPUT_KIT,
        code: [1, 2, 3, 4, 5].map((i) => `/** Field ${i}. */\nexport function Field${i}() {\n  return <input type="text" />;\n}\n`).join('\n')
          + '\n/** Terms box. */\nexport function Agree() {\n  return <input type="checkbox" />;\n}\n' },
      // Renders count toward the Button each file imports, through an alias too: never the one nothing
      // renders. That unused a/Button's own raw `<button>` is the sixth finding.
      { name: 'raw buttons name the same-named Button the project imports', path: 'Pads.tsx', count: 6, mentions: ['ui/button.tsx, rendered in 2 files'], files: TWO_BUTTONS,
        code: [1, 2, 3, 4, 5].map((i) => `/** Pad ${i}. */\nexport function Pad${i}() {\n  return <button type="button">${i}</button>;\n}\n`).join('\n') },
      // Renders through a barrel, one renamed, reach ui/TextArea; the unused docs one's own textarea is the sixth.
      { name: 'raw textareas name the wrapper reached through a barrel and a renamed import', path: 'Forms.tsx', count: 6, mentions: ['ui/TextArea.tsx, rendered in 2 files'], files: BARREL_TEXTAREAS,
        code: [1, 2, 3, 4, 5].map((i) => `/** Form ${i}. */\nexport function Form${i}() {\n  return <textarea />;\n}\n`).join('\n') },
      // A default import names the file's default component though the file exports a TableRow too.
      { name: 'raw tables name the default-imported Table, though its file exports more', path: 'Grids.tsx', count: 6, mentions: ['ui/Table.tsx, rendered in 3 files'], files: DEFAULT_TABLES,
        code: [1, 2, 3, 4, 5].map((i) => `/** Grid ${i}. */\nexport function Grid${i}() {\n  return <table />;\n}\n`).join('\n') },
    ],
    valid: [
      { name: 'two same-named selects both in use are a tie', path: 'Picks.tsx', files: TWO_SELECTS,
        code: [1, 2, 3, 4, 5].map((i) => `/** Pick ${i}. */\nexport function Pick${i}() {\n  return <select />;\n}\n`).join('\n') },
    ],
  },
  'complexity': {
    valid: [
      { name: 'two components that render each other: an import cycle, which circular-dependency reports, not a second finding here', path: 'Ping.tsx', ownProject: true,
        code: "import { Pong } from './Pong';\n\n/** Ping. */\nexport function Ping({ n }: { n: number }) {\n  return n > 0 ? <Pong n={n - 1} /> : <span>ping</span>;\n}\n",
        files: { 'Pong.tsx': "import { Ping } from './Ping';\n\n/** Pong. */\nexport function Pong({ n }: { n: number }) {\n  return n > 0 ? <Ping n={n - 1} /> : <span>pong</span>;\n}\n" },
      },
    ],
  },
  'missing-props': {
    invalid: [
      { name: 'props typed any validate nothing', path: 'Price.tsx', count: 1,
        code: "/** A price tag. */\nexport function Price(props: any) {\n  return <span>{props.amount}</span>;\n}\n" },
      { name: 'a component type over any validates nothing', path: 'Badge.tsx', count: 1,
        code: "import type { FC } from 'react';\n\n/** A status badge. */\nexport const Badge: FC<any> = ({ status }) => <span>{status}</span>;\n" },
      { name: 'a class component over Component<any> validates nothing', path: 'Banner.tsx', count: 1,
        code: "import { Component } from 'react';\n\n/** A banner. */\nexport class Banner extends Component<any> {\n  render() {\n    return <span>{this.props.text}</span>;\n  }\n}\n" },
    ],
    valid: [
      { name: 'a component type over a props interface validates', path: 'Badge.tsx', nearMiss: true,
        code: "import type { FC } from 'react';\n\n/** A status badge. */\nexport const Badge: FC<{ status: string }> = ({ status }) => <span>{status}</span>;\n" },
    ],
  },
  'no-error-boundary': {
    invalid: [
      { name: 'anchored at the root that renders the components, not the busiest leaf page', path: 'main.tsx', ownProject: true,
        code: APP, files: { ...widgets(11), 'Gallery.tsx': GALLERY }, count: 1, at: { line: 14 }, mentions: ['below App'] },
      { name: 'between roots that render equally many components, the one with more elements', path: 'Shell.tsx', ownProject: true,
        code: SHELL, files: { ...widgets(10), 'Kiosk.tsx': KIOSK }, count: 1, mentions: ['below Shell'] },
    ],
  },
};
