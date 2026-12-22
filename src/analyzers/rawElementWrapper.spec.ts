/** Which component raw-element names as "what this project uses" for an element. */
import { describe, it, expect } from 'vitest';
import { checkRawElements, DEFAULT_REACT_CONFIG } from './reactAnalyzer.js';
import type { ComponentScanResult, JsxElementDetail } from '../types.js';

const ROOT = '/proj';

/** One component in its own file, rendering `tags` (each tag on its own line). */
function component(
  name: string,
  tags: string[],
  opts: { exported?: boolean; details?: JsxElementDetail[] } = {},
): ComponentScanResult {
  const filePath = `${ROOT}/src/${name}.tsx`;
  return {
    filePath,
    imports: [],
    components: [
      {
        name,
        filePath,
        lineNumber: 1,
        entityType: 'component',
        componentType: 'functional',
        isExported: opts.exported ?? true,
        jsxElements: tags,
        jsxElementDetails: opts.details ?? tags.map((tagName, i) => ({ tagName, line: i + 2, attributes: [] })),
      } as ComponentScanResult['components'][number],
    ],
  };
}

/** `count` components that each render `tag` raw. */
function rawUsers(tag: string, count: number, prefix = 'Screen'): ComponentScanResult[] {
  return Array.from({ length: count }, (_, i) => component(`${prefix}${i}`, ['div', tag]));
}

/** `count` components that each render the component `name`. */
function renderersOf(name: string, count: number): ComponentScanResult[] {
  return Array.from({ length: count }, (_, i) => component(`${name}User${i}`, ['div', name]));
}

const run = (scans: ComponentScanResult[]) => checkRawElements(scans, DEFAULT_REACT_CONFIG, ROOT);

describe('raw-element names the widely rendered wrapper', () => {
  it('names the Button rendered by 6 components, not a one-off button rendered by 1', () => {
    const findings = run([
      component('Button', ['button', 'span']),
      component('OpenReportButton', ['button', 'Dialog']),
      ...renderersOf('Button', 6),
      ...renderersOf('OpenReportButton', 1),
      ...rawUsers('button', 5),
    ]);
    // The five raw users, plus the one-off component's own raw <button>.
    expect(findings).toHaveLength(6);
    for (const f of findings) {
      expect(f.message).toContain('`Button`');
      expect(f.message).not.toContain('OpenReportButton');
    }
  });

  it('reports no <input> finding when the only input component is a password pair', () => {
    const findings = run([
      component('PasswordPairFields', ['Field', 'input']),
      ...renderersOf('PasswordPairFields', 1),
      ...rawUsers('input', 5),
    ]);
    expect(findings.filter((f) => f.message.includes('<input'))).toHaveLength(0);
  });

  it('takes no wrapper from a button component only one other component renders', () => {
    const findings = run([component('IconButton', ['button']), ...renderersOf('IconButton', 1), ...rawUsers('button', 5)]);
    expect(findings).toHaveLength(0);
  });

  it('prefers the more widely rendered button component over the shorter name', () => {
    const findings = run([
      component('Button', ['button']),
      component('AppButton', ['button', 'span']),
      ...renderersOf('Button', 2),
      ...renderersOf('AppButton', 8),
      ...rawUsers('button', 5),
    ]);
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) expect(f.message).toContain('`AppButton`');
  });

  it('does not take a widely rendered component that only contains a button as the button wrapper', () => {
    const findings = run([component('Toolbar', ['div', 'button']), ...renderersOf('Toolbar', 10), ...rawUsers('button', 5)]);
    expect(findings).toHaveLength(0);
  });

  it('takes no wrapper when two exported components share the name, since a tag cannot say which is meant', () => {
    const contentTable = component('Table', ['table']);
    const uiTable = { ...component('Table', ['div', 'table']), filePath: `${ROOT}/ui/Table.tsx` };
    uiTable.components[0] = { ...uiTable.components[0], filePath: uiTable.filePath };
    const findings = run([contentTable, uiTable, ...renderersOf('Table', 9), ...rawUsers('table', 5)]);
    expect(findings).toHaveLength(0);
  });

  it('gives the wrapper path relative to the project root, with how widely it is used', () => {
    const [finding] = run([component('Button', ['button']), ...renderersOf('Button', 3), ...rawUsers('button', 5)]);
    expect(finding.message).toContain('(src/Button.tsx, rendered in 3 files)');
    expect(finding.message).not.toContain(ROOT);
    expect(finding.suggestion).toContain('Render <Button> here instead of a raw <button>');
  });

  it('does not take a component rendered only inside one file as the wrapper', () => {
    // Two components in one onboarding step render the onboarding table; no other file does.
    const step = component('StepOne', ['OnboardingTable', 'div']);
    step.components.push({ ...step.components[0], name: 'StepOneSummary', line: 30 });
    const onboarding = component('OnboardingTable', ['table', 'TableHeader']);
    const rawUsers = Array.from({ length: 5 }, (_, i) => component(`Report${i}`, ['div', 'table']));
    expect(run([step, onboarding, ...rawUsers])).toEqual([]);
  });

  it('applies a wrapper that pins type="file" only to raw file inputs', () => {
    const fileDetail = (line: number): JsxElementDetail => ({
      tagName: 'input',
      line,
      attributes: [{ name: 'type', line, valueKind: 'string', value: 'file' }],
    });
    const textUsers = rawUsers('input', 5, 'Form');
    const fileUsers = Array.from({ length: 5 }, (_, i) =>
      component(`Upload${i}`, ['div', 'input'], { details: [fileDetail(3)] }),
    );
    const findings = run([
      component('FileInput', ['button', 'input'], { details: [fileDetail(4)] }),
      ...renderersOf('FileInput', 4),
      ...textUsers,
      ...fileUsers,
    ]);
    expect(findings.map((f) => f.componentName).sort()).toEqual(fileUsers.map((s) => s.components[0].name).sort());
    expect(findings[0].message).toContain('raw `<input type="file">`');
  });
});

/** `component(...)` moved to `dir` under the project root. */
function inDir(dir: string, scan: ComponentScanResult): ComponentScanResult {
  const filePath = `${ROOT}/${dir}/${scan.components[0].name}.tsx`;
  return { ...scan, filePath, components: scan.components.map((c) => ({ ...c, filePath })) };
}

/** `count` components outside the kit's folder that each render `name`. */
function consumersOf(name: string, count: number): ComponentScanResult[] {
  return renderersOf(name, count).map((scan) => inDir('features', scan));
}

describe('raw-element leaves the project\'s own primitives and role-changed elements alone', () => {
  const library = [
    component('Button', ['button']),
    ...renderersOf('Button', 6),
    ...rawUsers('button', 5),
  ];
  const named = (findings: ReturnType<typeof run>) => findings.map((f) => f.componentName);

  it('a peer primitive beside the wrapper (BigButton, rendered in 3 files) is not reported', () => {
    const findings = run([...library, component('BigButton', ['button']), ...consumersOf('BigButton', 3)]);
    expect(named(findings)).not.toContain('BigButton');
    expect(findings).toHaveLength(5);
  });

  it('a component named for the element but rendered in one file is still reported', () => {
    const findings = run([...library, component('CopyButton', ['button']), ...renderersOf('CopyButton', 1)]);
    expect(named(findings)).toContain('CopyButton');
  });

  it('a widely rendered button component outside the wrapper\'s directory is still reported', () => {
    const findings = run([...library, inDir('features', component('BigButton', ['button'])), ...renderersOf('BigButton', 3)]);
    expect(named(findings)).toContain('BigButton');
  });

  it('a reused kit component beside the wrapper (Dialog\'s close button) is not reported', () => {
    const dialog = component('Dialog', ['div', 'button']);
    const findings = run([...library, dialog, ...consumersOf('Dialog', 3)]);
    expect(named(findings)).not.toContain('Dialog');
    expect(findings).toHaveLength(5);
  });

  it('a private helper inside a reused kit component\'s file is part of the kit', () => {
    const table = component('DataTable', ['table', 'RowButton']);
    const helper = { ...table.components[0], name: 'RowButton', isExported: false, jsxElements: ['button'], jsxElementDetails: [{ tagName: 'button', line: 9, attributes: [] }] };
    const file = { ...table, components: [table.components[0], helper] } as ComponentScanResult;
    const findings = run([...library, file, ...consumersOf('DataTable', 3)]);
    expect(named(findings)).not.toContain('RowButton');
  });

  it('a private helper in a screen\'s file is still reported', () => {
    const screen = component('SettingsScreen', ['div', 'Row']);
    const helper = { ...screen.components[0], name: 'Row', isExported: false, jsxElements: ['button'], jsxElementDetails: [{ tagName: 'button', line: 9, attributes: [] }] };
    const file = { ...screen, components: [screen.components[0], helper] } as ComponentScanResult;
    const findings = run([...library, file, ...renderersOf('SettingsScreen', 1)]);
    expect(named(findings)).toContain('Row');
  });

  it('a feature component rendered only by its neighbours is still reported, however often', () => {
    const findings = run([...library, component('FooterBar', ['div', 'button']), ...renderersOf('FooterBar', 3)]);
    expect(named(findings)).toContain('FooterBar');
  });

  it('a screen in the wrapper\'s folder, rendered once, is still reported', () => {
    const findings = run([...library, component('SettingsScreen', ['div', 'button']), ...renderersOf('SettingsScreen', 1)]);
    expect(named(findings)).toContain('SettingsScreen');
  });

  it('a raw button outside the kit\'s folder still names Button', () => {
    const findings = run([...library, inDir('features', component('Report', ['div', 'button']))]);
    const report = findings.find((f) => f.componentName === 'Report');
    expect(report?.message).toContain('`Button`');
  });

  it('a <button role="switch"> is another control, not a raw Button', () => {
    const toggle = component('Toggle', ['button'], {
      details: [{ tagName: 'button', line: 3, attributes: [{ name: 'role', valueKind: 'string', value: 'switch' }] } as JsxElementDetail],
    });
    expect(named(run([...library, toggle]))).not.toContain('Toggle');
    const plain = component('Clicker', ['button'], {
      details: [{ tagName: 'button', line: 3, attributes: [{ name: 'role', valueKind: 'string', value: 'button' }] } as JsxElementDetail],
    });
    expect(named(run([...library, plain]))).toContain('Clicker');
  });
});
