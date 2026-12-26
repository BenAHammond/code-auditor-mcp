/**
 * React component cases. missing-props: a props parameter typed `any` (or a
 * component type over `any`) validates nothing, so it is reported like an
 * untyped one. no-error-boundary: the finding is anchored at the app's root,
 * the unrendered component that renders the most of the project's components,
 * not at a leaf page that merely holds the most `<div>`s.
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

/** React cases by rule ID. */
export const REACT_CASES: CaseSamples = {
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
