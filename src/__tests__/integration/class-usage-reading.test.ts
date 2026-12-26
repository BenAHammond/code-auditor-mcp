/**
 * Which class attributes the audit reads as class usage, shown through
 * styles/undefined-class: a class used but defined in no stylesheet is
 * reported (a diagnostic naming the class), so the reported set is exactly the
 * set of usages read.
 * - JSX (`className`) and markup (`class` in .vue/.svelte/.astro) are read;
 * - `class` inside an identifier or a SQL string in a JSX file is not an
 *   attribute (`error_class = '…'`, `myclassName`, `foo_class`);
 * - plain .ts, .json and .go never carry real class attributes: a `class="…"`
 *   there is inside a string literal (generated HTML, a report snippet);
 * - .html is not discovered by default, so its classes are not read.
 *
 * Integration suite — real runAudit() + WASM.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'classes', dependencies: { react: '^18.0.0', vue: '^3.0.0' } }),
  'src/styles.css': '.known { color: red; }\n',
  'src/A.tsx': [
    "import './styles.css';",
    '/** A card. */',
    'export const A = () => <div className="known ghost-tsx">hi</div>;',
    "export const sql = \"UPDATE q SET error_class = 'ghost-sqlstr' WHERE id = 1\";",
    "export const myclassName = 'ghost-ident';",
    "export const foo_class = 'ghost-ident2';",
    '',
  ].join('\n'),
  'src/B.jsx': '/** A paragraph. */\nexport const B = () => <p className="ghost-jsx">x</p>;\n',
  'src/C.vue': '<template><p class="ghost-vue">x</p></template>\n',
  'src/D.svelte': '<p class="ghost-svelte">x</p>\n',
  'src/E.astro': '<p class="ghost-astro">x</p>\n',
  'src/page.html': '<p class="ghost-html">x</p>\n',
  'src/gen.ts': '/** Generated report markup. */\nexport const html = `<div class="ghost-ts">x</div>`;\n',
  'src/data.json': '{"snippet":"<div className=\\"ghost-json\\">"}\n',
  'src/x.go': 'package p\n\nconst s = `<div class="ghost-go">`\n',
};

let dir: string;
let undefinedClasses: string[];

describe('which class attributes are read', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ca-class-usage-')));
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const fromFindings = Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'styles/undefined-class')
      .map((v) => v.symbol ?? v.message);
    const fromDiagnostics = ((result.metadata as { diagnostics?: Array<{ kind: string; details?: { className?: string } }> })?.diagnostics ?? [])
      .filter((d) => d.kind === 'undefined-class-not-found')
      .map((d) => d.details?.className ?? '');
    undefinedClasses = [...new Set([...fromFindings, ...fromDiagnostics])].sort();
  }, 180_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads JSX and markup class attributes, and nothing else', () => {
    expect(undefinedClasses).toEqual(['ghost-astro', 'ghost-jsx', 'ghost-svelte', 'ghost-tsx', 'ghost-vue']);
  });

  it('a defined class is not reported', () => {
    expect(undefinedClasses).not.toContain('known');
  });
});
