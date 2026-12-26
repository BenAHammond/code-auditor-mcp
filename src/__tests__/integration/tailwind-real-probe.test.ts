/**
 * The Tailwind probe against the real compiler. The installed projects are
 * committed fixtures (fixtures/tailwind-v4-plugins, fixtures/tailwind-v3-array)
 * audited in place, read only: Node's own loader imports tailwindcss and
 * requires tailwind.config.js from the real disk, which the in-memory test
 * filesystem can't serve. Each fixture's node_modules/tailwindcss is a symlink
 * to the real package (code-auditor's dev dependencies: v4 as `tailwindcss`,
 * v3 as `tailwindcss-v3`), so a class is valid exactly when Tailwind itself
 * says so. styles/undefined-class reports each class
 * Tailwind does not define (an `undefined-class-not-found` diagnostic), so the
 * reported set is what the probe could not validate.
 * - v4, plugins imported from a stylesheet with no @theme block: the plugins'
 *   utilities are valid. The packages export their CSS three ways (a bare
 *   package with a `style` condition, a subpath export, a scoped subpath
 *   export), and an import nothing resolves breaks nothing.
 * - v4 marked only by `@import "tailwindcss"`, with nothing installed: the
 *   probe can't validate, so undefined-class stands down and says why rather
 *   than reporting core utilities.
 * - v3 with a fontSize array (`hero: ['1.875rem', { lineHeight }]`): the array
 *   is its size. `text-hero` is valid, `text-hero-0` is not, and no token is
 *   named with an array index.
 *
 * Integration suite — real runAudit() + WASM + the real Tailwind packages.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'node:url';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

interface Outcome {
  notFound: string[];
  disabled: string[];
  styleFindings: string[];
}

async function auditProject(dir: string): Promise<Outcome> {
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const diagnostics = (result.metadata as { diagnostics?: Array<{ kind: string; details?: Record<string, unknown> }> })?.diagnostics ?? [];
    return {
      notFound: diagnostics.filter((d) => d.kind === 'undefined-class-not-found').map((d) => String(d.details?.className)).sort(),
      disabled: diagnostics.filter((d) => d.kind === 'undefined-class-disabled').map((d) => String(d.details?.configFailureReason)),
      styleFindings: Object.values(result.analyzerResults ?? {})
        .flatMap((a) => a.violations ?? [])
        .filter((v) => v.rule.startsWith('styles/'))
        .map((v) => `${v.rule} ${v.message}`),
    };
}

/** Audit a project written to the in-memory temp dir. */
async function auditWritten(files: Record<string, string>): Promise<Outcome> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ca-tw-probe-')));
  try {
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    return await auditProject(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

let v4Plugins: Outcome;
let v4Uninstalled: Outcome;
let v3Array: Outcome;

describe('the Tailwind probe against the real compiler', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();

    v4Plugins = await auditProject(join(FIXTURES, 'tailwind-v4-plugins'));

    v4Uninstalled = await auditWritten({
      'package.json': JSON.stringify({ name: 'v4-bare', dependencies: { react: '^18.0.0', tailwindcss: '^4.3.5' } }),
      'src/app.css': '@import "tailwindcss";\n',
      'src/A.tsx': "import './app.css';\n/** A card. */\nexport const A = () => <div className=\"flex p-4 ghost-utility\">hi</div>;\n",
    });

    v3Array = await auditProject(join(FIXTURES, 'tailwind-v3-array'));
  }, 300_000);

  it('v4: utilities from imported plugins are valid, in a stylesheet with no @theme block', () => {
    expect(v4Plugins.notFound).toEqual(['ghost-utility']);
  });

  it('v4 with nothing installed: undefined-class stands down and says why', () => {
    expect(v4Uninstalled.notFound).toEqual([]);
    expect(v4Uninstalled.disabled).toEqual(['tailwindcss not found in project node_modules']);
  });

  it('v3: a fontSize array is its size, and no token is named with an array index', () => {
    expect(v3Array.notFound).toEqual(['ghost-utility', 'text-hero-0']);
    expect(v3Array.styleFindings.filter((f) => /fontSize\.hero\.\d/.test(f))).toEqual([]);
    expect(v3Array.styleFindings).toContain(
      'styles/token-bypass Token bypass: "#3b82f6" for "color" matches design token "colors.brand.500" but was used as a raw value.',
    );
  });
});
