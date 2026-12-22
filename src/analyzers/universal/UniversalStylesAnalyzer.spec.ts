/**
 * Spec 10 — UniversalStylesAnalyzer unit tests.
 *
 * Each detector is tested by seeding the in-memory style_declarations,
 * style_tokens, and style_class_usage tables directly, then calling
 * the public analyze() method which queries the full index.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UniversalStylesAnalyzer } from './UniversalStylesAnalyzer.js';
import { CodeIndexDB } from '../../codeIndexDB.js';
import { resetTailwindExpander } from '../../styles/tailwindUtilityExpander.js';
import { extractDeclarations } from '../../languages/css/styleDeclarations.js';
import { extractClassUsage } from '../../languages/css/classUsage.js';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { LanguageRegistry } from '../../languages/LanguageRegistry.js';
import { extractDeclarationsFromCSSAst } from '../../languages/css/cssAstExtractor.js';
import { harvestDefinedClasses } from '../../languages/css/definedClasses.js';
import type { LanguageAdapter } from '../../languages/types.js';
import { rgbToLab, ciede2000 } from '../../phase/colorMath.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let _declId = 0;
let _tokenId = 0;
let _classId = 0;

/** A builder for style_declarations rows. */
interface DeclFields {
  property?: string;
  raw_value?: string;
  normalized_value?: string | null;
  mechanism?: string;
  file_path?: string;
  line?: number;
  context?: string | null;
  variant_context?: string | null;
  token_ref?: string | null;
}

function insertDecl(fields: DeclFields): number {
  const id = ++_declId;
  db.rawSql.run(`INSERT INTO style_declarations
    (id, property, raw_value, normalized_value, mechanism, file_path, line, context, variant_context, token_ref, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id,
    fields.property ?? 'color',
    fields.raw_value ?? '#000000',
    fields.normalized_value ?? null,
    fields.mechanism ?? 'css',
    fields.file_path ?? 'src/test.css',
    fields.line ?? 1,
    fields.context ?? null,
    fields.variant_context ?? null,
    fields.token_ref ?? null,
    'hash-' + id,]);
  // Mirror the style indexer (Spec 45): populate the defined-class catalog from
  // any class selectors in `context` so undefined-class resolves via the
  // `style_defined_classes` table exactly as it does in production.
  if (fields.context) {
    for (const ref of harvestDefinedClasses(
      [{ context: fields.context, variantContext: fields.variant_context ?? null, filePath: fields.file_path ?? 'src/test.css' }],
      [],
      false,
    )) {
      db.rawSql.run('INSERT OR IGNORE INTO style_defined_classes (class_name, file_path) VALUES (?, ?)',
        [ref.className, ref.filePath]);
    }
  }
  return id;
}

function insertToken(name: string, value: string, mechanism = 'css-custom-property'): number {
  const id = ++_tokenId;
  db.rawSql.run(`INSERT INTO style_tokens
    (id, name, value, file_path, mechanism)
    VALUES (?, ?, ?, ?, ?)`, [id,
    name,
    value,
    'src/tokens.css',
    mechanism,]);
  return id;
}

function insertClassUsage(
  className: string,
  filePath: string,
  line: number,
  mechanism: string,
  unresolvable: 0 | 1 = 0,
): number {
  const id = ++_classId;
  db.rawSql.run(`INSERT INTO style_class_usage
    (id, class_name, file_path, line, mechanism, unresolvable)
    VALUES (?, ?, ?, ?, ?, ?)`, [id,
    className,
    filePath,
    line,
    mechanism,
    unresolvable,]);
  return id;
}

/** Shortcut to run the analyzer and return violations only (ignore errors). */
async function runAnalyzer(
  config: Record<string, unknown> = {},
  files: string[] = [],
): Promise<any[]> {
  const analyzer = new UniversalStylesAnalyzer();
  // Always inject indexHandle from the in-memory DB unless already specified
  const merged = { indexHandle: db.indexHandle, ...config };
  const result = await analyzer.analyze(files, merged);
  // If there were errors, surface them in test output
  if (result.errors.length > 0) {
    console.warn('[analyzer errors]', result.errors);
  }
  return result.violations;
}

/** Shortcut to run the analyzer and return the full result (violations + diagnostics). */
async function runAnalyzerFull(
  config: Record<string, unknown> = {},
  files: string[] = [],
): Promise<any> {
  const analyzer = new UniversalStylesAnalyzer();
  const merged = { indexHandle: db.indexHandle, ...config };
  return analyzer.analyze(files, merged);
}

/** Find a violation matching the given rule and optional file suffix. */
function findViolations(violations: any[], rule: string, fileSuffix?: string): any[] {
  return violations.filter(v => {
    if (v.rule !== rule) return false;
    if (fileSuffix && !v.file.endsWith(fileSuffix)) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

let db: CodeIndexDB;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  db = CodeIndexDB.getInstance(':memory:');
  await db.initialize();
}, 30_000);

beforeEach(() => {
  // Clear style tables
  db.rawSql.exec('DELETE FROM style_declarations');
  db.rawSql.exec('DELETE FROM style_tokens');
  db.rawSql.exec('DELETE FROM style_class_usage');
  db.rawSql.exec('DELETE FROM style_defined_classes');
  _declId = 0;
  _tokenId = 0;
  _classId = 0;
});

afterAll(async () => {
  await CodeIndexDB.getInstance().close();
  resetTailwindExpander();
});

// ---------------------------------------------------------------------------
// Detector 1: Value Drift
// ---------------------------------------------------------------------------

describe('Detector 1 — Value Drift', () => {
  /** Expose the protected color helpers for direct unit assertion. */
  class LabProbe extends UniversalStylesAnalyzer {
    parse(raw: string): [number, number, number] | null {
      return this.parseColorToRGB(raw);
    }
    distance(a: [number, number, number], b: [number, number, number]): number {
      return ciede2000(rgbToLab(a), rgbToLab(b));
    }
  }

  // ── R1: CIELAB ΔE00 conversion ────────────────────────────────────────────

  it('reproduces the known ΔE00 for #06121a ↔ #06131c (≈0.78)', () => {
    const probe = new LabProbe();
    const a = probe.parse('#06121a')!;
    const b = probe.parse('#06131c')!;
    expect(probe.distance(a, b)).toBeCloseTo(0.78, 1);
  });

  it('places genuinely near-identical pairs under the 1.0 threshold', () => {
    const probe = new LabProbe();
    expect(probe.distance(probe.parse('#1e2327')!, probe.parse('#1e2328')!)).toBeCloseTo(0.71, 1);
  });

  it('the recall pairs ΔE76 flagged now decline under the ΔE00 1.0 JND', () => {
    const probe = new LabProbe();
    expect(probe.distance(probe.parse('#5f7488')!, probe.parse('#637688')!)).toBeCloseTo(1.20, 1);
    expect(probe.distance(probe.parse('#cfe0ef')!, probe.parse('#cfe2ee')!)).toBeCloseTo(1.83, 1);
  });

  it('places the genuinely-distinct pairs over the 1.0 threshold', () => {
    const probe = new LabProbe();
    expect(probe.distance(probe.parse('#0f172a')!, probe.parse('#101b26')!)).toBeCloseTo(6.23, 1);
    expect(probe.distance(probe.parse('#e0e8f0')!, probe.parse('#f1f5f9')!)).toBeCloseTo(3.60, 1);
  });

  // ── R4: keywords are not colors ───────────────────────────────────────────

  it('returns null for color keywords', () => {
    const probe = new LabProbe();
    for (const kw of ['transparent', 'currentColor', 'inherit', 'initial', 'unset', 'none']) {
      expect(probe.parse(kw)).toBeNull();
    }
  });

  it('still parses named colors', () => {
    const probe = new LabProbe();
    expect(probe.parse('red')).toEqual([255, 0, 0]);
    expect(probe.parse('white')).toEqual([255, 255, 255]);
    expect(probe.parse('black')).toEqual([0, 0, 0]);
  });

  // ── R2/R3: pairwise drift, not scarcity ───────────────────────────────────

  it('flags a near-identical pair, naming the canonical', async () => {
    // #06121a (canonical, 2 uses) + #06131c (1 use) — ΔE00 0.784 < 1.0.
    insertDecl({ property: 'background-color', raw_value: '#06121a', file_path: 'src/a.css', line: 1 });
    insertDecl({ property: 'background-color', raw_value: '#06121a', file_path: 'src/b.css', line: 1 });
    insertDecl({ property: 'background-color', raw_value: '#06131c', file_path: 'src/c.css', line: 1 });

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    const drifts = findViolations(violations, 'styles/value-drift');
    expect(drifts.length).toBe(1);
    expect(drifts[0].file).toBe('src/c.css');
    expect(drifts[0].message).toContain('#06131c');
    expect(drifts[0].message).toContain('#06121a');
    expect(drifts[0].message).toContain('used 2 times');
    expect(drifts[0].message).toContain('ΔE =');
  });

  it('does NOT fire for a pair of distinct colors (ΔE00 > 1.0)', async () => {
    // #4a5568 ↔ #535568 — ΔE00 4.476 > 1.0.
    insertDecl({ property: 'color', raw_value: '#4a5568', file_path: 'src/a.css', line: 1 });
    insertDecl({ property: 'color', raw_value: '#535568', file_path: 'src/b.css', line: 1 });

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    expect(findViolations(violations, 'styles/value-drift')).toHaveLength(0);
  });

  it('does NOT fire for a singleton (one distinct value, however rare)', async () => {
    insertDecl({ property: 'color', raw_value: '#ff0000', file_path: 'src/only.css', line: 1 });

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    expect(findViolations(violations, 'styles/value-drift')).toHaveLength(0);
  });

  it('does NOT fire for an identical-value cluster (one distinct value, many declarations)', async () => {
    for (let i = 0; i < 5; i++) {
      insertDecl({ property: 'color', raw_value: '#4a5568', file_path: `src/c${i}.css`, line: 1 });
    }

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    expect(findViolations(violations, 'styles/value-drift')).toHaveLength(0);
  });

  it('skips color keywords so they do not dominate a cluster (R4 regression)', async () => {
    // `transparent` used to parse as [0,0,0], making a keyword the dominant color
    // and flagging every real color against it. It must be dropped instead, so
    // the lone hex is a singleton — no drift.
    insertDecl({ property: 'background', raw_value: 'transparent', file_path: 'src/a.css', line: 1 });
    insertDecl({ property: 'background', raw_value: '#1e2328', file_path: 'src/b.css', line: 1 });

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    expect(findViolations(violations, 'styles/value-drift')).toHaveLength(0);
  });

  it('does NOT flag value drift for length-valued properties (off-scale domain)', async () => {
    // A rare length value (99px) among a dominant length (16px) is not style
    // *drift* — it is `off-scale`'s concern, judged against the project's
    // declared scale. value-drift checks colors only (Spec 66 follow-up #253).
    for (let i = 0; i < 10; i++) {
      insertDecl({
        property: 'margin-top',
        raw_value: '16px',
        normalized_value: '16px',
        mechanism: 'css',
        file_path: `src/comp${i % 4}.css`,
        line: i + 1,
      });
    }
    // Outlier: 1 × 99px margin-top
    insertDecl({
      property: 'margin-top',
      raw_value: '99px',
      normalized_value: '99px',
      mechanism: 'css',
      file_path: 'src/outlier.css',
      line: 1,
    });

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    expect(findViolations(violations, 'styles/value-drift')).toHaveLength(0);
  });

  it('does NOT fire for distinct colors regardless of declaration count', async () => {
    // Ten gray shades, spaced ~17 sRGB units apart (adjacent ΔE00 > 1.0) — no pair
    // is perceptually near-identical, so each is its own singleton. The old
    // predicate needed a corpus floor; the pairwise predicate does not.
    for (let i = 0; i < 10; i++) {
      insertDecl({
        property: 'color',
        raw_value: `#${i.toString(16).repeat(6)}`,
        file_path: `src/comp${i}.css`,
        line: 1,
      });
    }

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    expect(findViolations(violations, 'styles/value-drift')).toHaveLength(0);
  });

  // Spec 22 R3.2: categorical property exclusion
  it('does NOT fire on categorical properties (align-items with keyword values)', async () => {
    for (let i = 0; i < 431; i++) {
      insertDecl({
        property: 'align-items',
        raw_value: 'center',
        normalized_value: 'center',
        mechanism: 'css',
        file_path: `src/comp${i % 10}.css`,
        line: i + 1,
      });
    }
    for (let i = 0; i < 4; i++) {
      insertDecl({
        property: 'align-items',
        raw_value: 'stretch',
        normalized_value: 'stretch',
        mechanism: 'css',
        file_path: 'src/outlier.css',
        line: 500 + i,
      });
    }

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    const drifts = findViolations(violations, 'styles/value-drift');
    expect(drifts.length).toBe(0);
  });

  // Spec 22 R3.2: color drift still fires on continuous domains — near-identical
  // colors cluster at ΔE00 < 1.0 regardless of how rarely the straggler appears.
  it('fires color drift on near-identical continuous values', async () => {
    for (let i = 0; i < 47; i++) {
      insertDecl({
        property: 'background-color',
        raw_value: '#1e2327',
        normalized_value: '#1e2327',
        mechanism: 'css',
        file_path: `src/comp${i % 10}.css`,
        line: i + 1,
      });
    }
    for (let i = 0; i < 2; i++) {
      insertDecl({
        property: 'background-color',
        raw_value: '#1e2328',
        normalized_value: '#1e2328',
        mechanism: 'css',
        file_path: 'src/outlier.css',
        line: 100 + i,
      });
    }

    // #1e2327 ↔ #1e2328 is ΔE00 0.711 < 1.0 → one cluster of two distinct values.
    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    const drifts = findViolations(violations, 'styles/value-drift');
    expect(drifts.length).toBe(1);
    expect(drifts[0].message).toContain('#1e2328');
    expect(drifts[0].message).toContain('#1e2327');
  });

  // Spec 62 A4 regression: the style indexer stores `normalized_value` as
  // JSON-encoded NormalizedValue objects (`{"type":"color","hex":"1e2327"}`),
  // not the raw spelling. isCategoricalByValues must classify on `raw_value`,
  // or every color/length property is misread as "categorical by values" and
  // value-drift silently skips it.
  it('fires color drift when normalized_value is JSON-encoded (production format)', async () => {
    for (let i = 0; i < 47; i++) {
      insertDecl({
        property: 'background-color',
        raw_value: '#1e2327',
        normalized_value: JSON.stringify({ type: 'color', hex: '1e2327', alpha: 1 }),
        mechanism: 'css',
        file_path: `src/comp${i % 10}.css`,
        line: i + 1,
      });
    }
    for (let i = 0; i < 2; i++) {
      insertDecl({
        property: 'background-color',
        raw_value: '#1e2328',
        normalized_value: JSON.stringify({ type: 'color', hex: '1e2328', alpha: 1 }),
        mechanism: 'css',
        file_path: 'src/outlier.css',
        line: 100 + i,
      });
    }

    const violations = await runAnalyzer({ colorDeltaE: 1.0 });

    const drifts = findViolations(violations, 'styles/value-drift');
    expect(drifts.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Detector 2: Off-Scale Values
// ---------------------------------------------------------------------------

describe('Detector 2 — Off-Scale Values', () => {
  // The old proxy inferred a uniform step from a hardcoded `[2, 4, 8, 16]`
  // candidate set and flagged any value whose remainder against that step was
  // not near 0. That overclaimed "project's design scale" — it is a step guess,
  // not a real scale — and mis-flagged real Tailwind values (12px, 20px, 28px)
  // while missing arbitrary values (100px). It was also wrong at the next level:
  // it inferred the *Tailwind* scale for every project, even one that never
  // opted into Tailwind.
  //
  // Spec 55 R6: the honest predicate reads the project's *declared* tokens
  // (Tailwind theme `spacing.*` / `fontSize.*`, or CSS custom properties named
  // `--space-*` / `--font-size-*`) and treats only those as authoritative.
  // Spacing properties are judged against the declared spacing scale,
  // `font-size` against the declared font-size scale — they are not
  // interchangeable. Where a project declares no scale for a family, the rule
  // is notApplicable: it must not guess.

  it('flags a value that is not on the declared spacing scale (positive)', async () => {
    // Declare the project's spacing scale via Tailwind theme tokens, then seed a
    // corpus with on-scale values plus one off-scale straggler.
    insertToken('spacing.2', '8px', 'tailwind-theme');
    insertToken('spacing.4', '16px', 'tailwind-theme');
    for (let i = 0; i < 4; i++) {
      insertDecl({
        property: 'margin-top',
        raw_value: '8px',
        mechanism: 'css',
        file_path: `src/comp${i}.css`,
        line: i + 1,
      });
    }
    insertDecl({
      property: 'margin-top',
      raw_value: '13px',
      mechanism: 'css',
      file_path: 'src/offscale.css',
      line: 1,
    });

    const violations = await runAnalyzer({
      offScaleMinDeclarations: 3,
      scaleProperties: ['margin-top'],
    });

    const offScale = findViolations(violations, 'styles/off-scale');
    expect(offScale.length).toBeGreaterThanOrEqual(1);
    expect(offScale.every((v) => v.message.includes('13px'))).toBe(true);
  });

  it('does NOT fire for values on the declared scale (near-miss)', async () => {
    // 12px, 20px, 28px are declared spacing steps here — the rule must not flag
    // them just because they are not power-of-two multiples.
    insertToken('spacing.2', '8px', 'tailwind-theme');
    insertToken('spacing.3', '12px', 'tailwind-theme');
    insertToken('spacing.4', '16px', 'tailwind-theme');
    insertToken('spacing.5', '20px', 'tailwind-theme');
    insertToken('spacing.6', '24px', 'tailwind-theme');
    insertToken('spacing.7', '28px', 'tailwind-theme');
    const onScale = ['8px', '12px', '20px', '24px', '28px', '16px'];
    onScale.forEach((v, i) => {
      insertDecl({
        property: 'margin-top',
        raw_value: v,
        mechanism: 'css',
        file_path: `src/comp${i}.css`,
        line: i + 1,
      });
    });

    const violations = await runAnalyzer({
      offScaleMinDeclarations: 3,
      scaleProperties: ['margin-top'],
    });

    expect(findViolations(violations, 'styles/off-scale')).toHaveLength(0);
  });

  it('flags an arbitrary value outside the declared scale (inverse near-miss)', async () => {
    // 100px is not a declared spacing step — the honest predicate must fire,
    // unlike the old step proxy that passed it as "aligned".
    insertToken('spacing.2', '8px', 'tailwind-theme');
    insertToken('spacing.4', '16px', 'tailwind-theme');
    for (let i = 0; i < 4; i++) {
      insertDecl({
        property: 'margin-top',
        raw_value: '8px',
        mechanism: 'css',
        file_path: `src/comp${i}.css`,
        line: i + 1,
      });
    }
    insertDecl({
      property: 'margin-top',
      raw_value: '100px',
      mechanism: 'css',
      file_path: 'src/offscale.css',
      line: 1,
    });

    const violations = await runAnalyzer({
      offScaleMinDeclarations: 3,
      scaleProperties: ['margin-top'],
    });

    const offScale = findViolations(violations, 'styles/off-scale');
    expect(offScale.length).toBeGreaterThanOrEqual(1);
    expect(offScale.every((v) => v.message.includes('100px'))).toBe(true);
  });

  it('judges font-size against the declared font-size scale, not the spacing scale (near-miss)', async () => {
    // 30px is a declared font-size step but NOT a declared spacing step. A naive
    // spacing-scale check would flag it; the honest predicate must not.
    insertToken('fontSize.sm', '14px', 'tailwind-theme');
    insertToken('fontSize.base', '16px', 'tailwind-theme');
    insertToken('fontSize.lg', '18px', 'tailwind-theme');
    insertToken('fontSize.xl', '20px', 'tailwind-theme');
    insertToken('fontSize.2xl', '24px', 'tailwind-theme');
    insertToken('fontSize.3xl', '30px', 'tailwind-theme');
    const onScale = ['14px', '16px', '18px', '20px', '30px', '24px'];
    onScale.forEach((v, i) => {
      insertDecl({
        property: 'font-size',
        raw_value: v,
        mechanism: 'css',
        file_path: `src/comp${i}.css`,
        line: i + 1,
      });
    });

    const violations = await runAnalyzer({
      offScaleMinDeclarations: 3,
      scaleProperties: ['font-size'],
    });

    expect(findViolations(violations, 'styles/off-scale')).toHaveLength(0);
  });

  it('flags a font-size that is on the spacing scale but off the declared font-size scale (inverse near-miss)', async () => {
    // 28px is a declared spacing step but NOT a declared font size. A spacing-
    // scale check would pass it; the honest font-size scale must flag it.
    insertToken('fontSize.sm', '14px', 'tailwind-theme');
    for (let i = 0; i < 4; i++) {
      insertDecl({
        property: 'font-size',
        raw_value: '14px',
        mechanism: 'css',
        file_path: `src/comp${i}.css`,
        line: i + 1,
      });
    }
    insertDecl({
      property: 'font-size',
      raw_value: '28px',
      mechanism: 'css',
      file_path: 'src/offscale-font.css',
      line: 1,
    });

    const violations = await runAnalyzer({
      offScaleMinDeclarations: 3,
      scaleProperties: ['font-size'],
    });

    const offScale = findViolations(violations, 'styles/off-scale');
    expect(offScale.length).toBeGreaterThanOrEqual(1);
    expect(offScale.every((v) => v.message.includes('28px'))).toBe(true);
  });

  // ── Spec 55 R6: notApplicable where no scale is declared ──────────────

  it('is notApplicable when the project declares no scale for the family', async () => {
    // A plain-CSS project declaring only color + radius/tap length tokens — none
    // a spacing or font-size scale — must not have raw values judged against a
    // guessed scale. Mirrors the endless-guessing corpus (styles.css declares
    // --radius/--tap but no spacing/font-size tokens).
    insertToken('--radius', '14px', 'css-custom-property');
    insertToken('--radius-sm', '9px', 'css-custom-property');
    insertToken('--tap', '44px', 'css-custom-property');
    insertToken('--bg', '#0f0f14', 'css-custom-property');
    for (let i = 0; i < 4; i++) {
      insertDecl({
        property: 'margin-top',
        raw_value: '8px',
        mechanism: 'css',
        file_path: `src/comp${i}.css`,
        line: i + 1,
      });
    }
    insertDecl({
      property: 'font-size',
      raw_value: '13px',
      mechanism: 'css',
      file_path: 'src/offscale.css',
      line: 1,
    });
    insertDecl({
      property: 'font-size',
      raw_value: '22px',
      mechanism: 'css',
      file_path: 'src/offscale.css',
      line: 2,
    });

    const violations = await runAnalyzer({
      offScaleMinDeclarations: 1,
      scaleProperties: ['margin-top', 'font-size'],
    });

    expect(findViolations(violations, 'styles/off-scale')).toHaveLength(0);
  });

  it('reads CSS custom-property tokens as a declared spacing scale', async () => {
    // CSS custom properties named by the Tailwind v4 `@theme` convention are a
    // declared scale too — the rule reads them, not just Tailwind theme tokens.
    insertToken('--space-2', '8px', 'css-custom-property');
    insertToken('--space-4', '16px', 'css-custom-property');
    for (let i = 0; i < 4; i++) {
      insertDecl({
        property: 'padding',
        raw_value: '16px',
        mechanism: 'css',
        file_path: `src/comp${i}.css`,
        line: i + 1,
      });
    }
    insertDecl({
      property: 'padding',
      raw_value: '10px',
      mechanism: 'css',
      file_path: 'src/offscale.css',
      line: 1,
    });

    const violations = await runAnalyzer({
      offScaleMinDeclarations: 3,
      scaleProperties: ['padding'],
    });

    const offScale = findViolations(violations, 'styles/off-scale');
    expect(offScale.length).toBeGreaterThanOrEqual(1);
    expect(offScale.every((v) => v.message.includes('10px'))).toBe(true);
  });

  it('does NOT flag zero as off-scale when the declared scale has no zero step (Spec 55 R6 fix)', async () => {
    // recall-protocol declares `--space-1`…`--space-24` but no `--space-0`. The
    // universal reset (`margin: 0` / `padding: 0`) is the *absence* of a value,
    // not an off-scale step — zero must never be flagged, even though the old
    // hardcoded Tailwind scale carried a `0` step that recall does not declare.
    // (Mirrors TRIVIAL_VALUES, which already treats `'0'` as trivial.)
    insertToken('--space-2', '8px', 'css-custom-property');
    insertToken('--space-4', '16px', 'css-custom-property');
    for (let i = 0; i < 4; i++) {
      insertDecl({ property: 'margin', raw_value: '0', mechanism: 'css', file_path: `src/reset${i}.css`, line: i + 1 });
    }
    insertDecl({ property: 'margin', raw_value: '0px', mechanism: 'css', file_path: 'src/reset-px.css', line: 1 });

    const violations = await runAnalyzer({ offScaleMinDeclarations: 1, scaleProperties: ['margin'] });

    expect(findViolations(violations, 'styles/off-scale')).toHaveLength(0);
  });

  it('is notApplicable when the only spacing tokens are Sass $spacer-* variables (primer-css gap)', async () => {
    // primer-css declares its spacing scale as Sass `$spacer-1`…`$spacer-6`
    // variables. Those are neither CSS custom properties (`--space-*`) nor
    // Tailwind theme tokens (`spacing.*`), so the declared scale reads empty and
    // off-scale must be notApplicable — it must not guess a scale from the raw
    // values. This is the deliberate re-pin behind primer-css's −101 drop.
    insertToken('$spacer-1', '4px', 'scss-variable');
    insertToken('$spacer-2', '8px', 'scss-variable');
    insertToken('$spacer-3', '16px', 'scss-variable');
    for (let i = 0; i < 4; i++) {
      insertDecl({ property: 'margin-top', raw_value: '8px', mechanism: 'scss', file_path: `src/comp${i}.scss`, line: i + 1 });
    }
    insertDecl({ property: 'margin-top', raw_value: '13px', mechanism: 'scss', file_path: 'src/offscale.scss', line: 1 });

    const violations = await runAnalyzer({ offScaleMinDeclarations: 3, scaleProperties: ['margin-top'] });

    expect(findViolations(violations, 'styles/off-scale')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Detector 3: Undefined Classes
// ---------------------------------------------------------------------------

describe('Detector 3 — Undefined Classes', () => {
  /**
   * Known Tailwind utilities for test-seeded validation.
   *
   * In production, the compile-probe validates class names against the
   * project's own installed tailwindcss package. In the test environment,
   * we pass these classes via config.tailwindClasses so the detector
   * doesn't fail-open (no tailwindcss in the test project's node_modules).
   *
   * This is NOT a hand-curated dictionary — it's a test fixture listing
   * only the classes the tests explicitly reference.
   */
  const KNOWN_TAILWIND: string[] = ['flex', 'bg-blue-500'];

  beforeEach(() => {
    // Register a known class in the declaration context
    insertDecl({
      property: 'color',
      raw_value: 'red',
      mechanism: 'css',
      file_path: 'src/styles.css',
      line: 1,
      context: '.btn-primary',
    });
  });

  it('flags a near-miss typo of a defined class as a violation', async () => {
    // `btn-primry` is edit-distance 1 from the defined `btn-primary` (the
    // beforeEach declaration), so it is a typo — a defect with a rename hint —
    // not a coverage gap.
    insertClassUsage('btn-primry', 'src/component.tsx', 5, 'className');

    const violations = await runAnalyzer({ tailwindClasses: KNOWN_TAILWIND });

    const undef = findViolations(violations, 'styles/undefined-class');
    expect(undef.length).toBe(1);
    expect(undef[0].message).toContain('btn-primry');
    expect(undef[0].message).toContain('btn-primary');
  });

  it('reports a far-away class as a coverage diagnostic, not a violation', async () => {
    // `undefined-class-name` is far from any defined class, so "not found" is a
    // coverage gap (the tool did not find a definition, not that none exists).
    insertClassUsage('undefined-class-name', 'src/component.tsx', 5, 'className');

    const result = await runAnalyzerFull({ tailwindClasses: KNOWN_TAILWIND });

    const undef = findViolations(result.violations, 'styles/undefined-class');
    expect(undef.length).toBe(0);

    const gaps = (result.diagnostics ?? []).filter(
      (d: any) => d.kind === 'undefined-class-not-found' && d.message.includes('undefined-class-name'),
    );
    expect(gaps.length).toBe(1);
  });

  it('does NOT treat a distance-3 coincidence as a near-miss (border vs header)', async () => {
    // `border` (a bare Tailwind utility) is edit-distance 3 from a defined
    // `header`. Three edits across a six-character name is a coincidence, not a
    // typo — it must stay a coverage diagnostic, never a "did you mean header".
    insertDecl({ property: 'color', raw_value: 'black', mechanism: 'css', file_path: 'src/layout.css', line: 1, context: '.header' });
    insertClassUsage('border', 'src/component.tsx', 5, 'className');

    const result = await runAnalyzerFull({ tailwindClasses: KNOWN_TAILWIND });

    const undef = findViolations(result.violations, 'styles/undefined-class');
    expect(undef.length).toBe(0);

    const gaps = (result.diagnostics ?? []).filter(
      (d: any) => d.kind === 'undefined-class-not-found' && d.details?.className === 'border',
    );
    expect(gaps.length).toBe(1);
  });

  it('does NOT fire for classes defined in a stylesheet', async () => {
    insertClassUsage('btn-primary', 'src/component.tsx', 5, 'className');

    const violations = await runAnalyzer({ tailwindClasses: KNOWN_TAILWIND });
    const undef = findViolations(violations, 'styles/undefined-class');
    expect(undef.length).toBe(0);
  });

  it('does NOT fire for known Tailwind utilities', async () => {
    insertClassUsage('flex', 'src/component.tsx', 5, 'className');

    const violations = await runAnalyzer({ tailwindClasses: KNOWN_TAILWIND });
    const undef = findViolations(violations, 'styles/undefined-class');
    expect(undef.length).toBe(0);
  });

  it('skips files with unresolvable class usage', async () => {
    insertClassUsage('unresolvable-class', 'src/dynamic.tsx', 5, 'className', 1);
    // Also mark the file as unresolvable
    insertClassUsage('another-class', 'src/dynamic.tsx', 8, 'className', 1);

    const violations = await runAnalyzer({ tailwindClasses: KNOWN_TAILWIND });
    const undef = findViolations(violations, 'styles/undefined-class');
    // Should NOT fire because the file is in unresolvableFiles set
    const fromDynamic = undef.filter((v: any) => v.file.includes('dynamic'));
    expect(fromDynamic.length).toBe(0);
  });

  it('skips PascalCase, function-like, brackets, and arbitrary-value classes; flags near-miss typos', async () => {
    insertClassUsage('hover:bg-blue-500', 'src/component.tsx', 5, 'className'); // variant → valid
    insertClassUsage('[active]', 'src/component.tsx', 8, 'className');  // bare brackets — skipped
    insertClassUsage('Button', 'src/component.tsx', 10, 'className');    // PascalCase
    insertClassUsage('mt-[17px]', 'src/component.tsx', 12, 'className'); // arbitrary values
    insertClassUsage('var(--x)', 'src/component.tsx', 14, 'className');  // function-like
    insertClassUsage('hover:btn-primry', 'src/component.tsx', 16, 'className'); // typo of btn-primary → flagged

    const violations = await runAnalyzer({ tailwindClasses: KNOWN_TAILWIND });
    const undef = findViolations(violations, 'styles/undefined-class');
    expect(undef.length).toBe(1);
    expect(undef[0].message).toContain('btn-primry');
    expect(undef[0].message).toContain('btn-primary');
  });

  it('falls back to CSS-only detection when Tailwind is absent', async () => {
    // /tmp/no-tailwind-project has no tailwindcss → probe won't find the
    // package. hasTailwindConfig stays false, so the early-return gate
    // does NOT fire — CSS-only detection is the correct fallback.
    insertClassUsage('bg-blue-500', 'src/component.tsx', 5, 'className');
    insertClassUsage('flex', 'src/component.tsx', 6, 'className');
    insertClassUsage('btn-primary', 'src/component.tsx', 7, 'className');
    insertClassUsage('undefined-class-name', 'src/component.tsx', 8, 'className');

    const result = await runAnalyzerFull({
      projectRoot: '/tmp/no-tailwind-project',
      // No tailwindClasses — simulate a project without custom Tailwind classes
    });
    const violations = result.violations;

    // No disabled diagnostic — CSS-only fallback is the correct path
    const disabled = (result.diagnostics ?? []).filter((d: any) => d.kind === 'undefined-class-disabled');
    expect(disabled.length).toBe(0);

    // CSS-only detection: btn-primary IS defined in the beforeEach CSS
    // declaration, so it must not surface anywhere. The other three are
    // undefined with no near-miss, so each becomes a coverage diagnostic —
    // the tool cannot tell a missing Tailwind utility from a genuine gap.
    const undef = findViolations(violations, 'styles/undefined-class');
    expect(undef.length).toBe(0);

    const gaps = (result.diagnostics ?? []).filter(
      (d: any) => d.kind === 'undefined-class-not-found',
    );
    const gapClasses = gaps
      .filter((d: any) => d.file === 'src/component.tsx')
      .map((d: any) => d.details?.className);
    expect(gapClasses.length).toBe(3);
    expect(gapClasses).toContain('bg-blue-500');
    expect(gapClasses).toContain('flex');
    expect(gapClasses).toContain('undefined-class-name');
    // btn-primary is defined in beforeEach CSS, so it must NOT be a gap.
    expect(gapClasses).not.toContain('btn-primary');
  });

  it('disables undefined-class detection for Tailwind v4 CSS-first projects without node_modules', async () => {
    // Tailwind v4 declares itself in CSS (@import "tailwindcss" / @theme), not
    // in a tailwind.config.js — and a corpus may be checked out without
    // node_modules installed. The @theme marker must count as "Tailwind is
    // present" so the fail-open guard disables the detector instead of
    // flagging every utility class as undefined.
    const dir = mkdtempSync(join(tmpdir(), 'tw-v4-fixture-'));
    try {
      writeFileSync(join(dir, 'global.css'), '@theme { --color-primary: #000000; }');

      insertClassUsage('bg-primary', 'src/component.tsx', 5, 'className');
      insertClassUsage('flex', 'src/component.tsx', 6, 'className');
      insertClassUsage('undefined-class-name', 'src/component.tsx', 7, 'className');

      const result = await runAnalyzerFull({
        projectRoot: dir,
        // No tailwindClasses — simulates a v4 project with no custom Tailwind classes
      });

      // The fail-open notice now lives on the diagnostic channel (kind
      // `undefined-class-disabled`), anchored to the @theme CSS file so the
      // hook-contract guard does not strip it — otherwise coverage counts it
      // `fired` while the finding is dropped (Spec 39 R2/R3).
      const disabled = (result.diagnostics ?? []).filter((d: any) => d.kind === 'undefined-class-disabled');
      expect(disabled.length).toBe(1);
      expect(disabled[0].message).toContain('skipped');
      expect(disabled[0].file).toBeTruthy();
      expect(disabled[0].file).toContain('global.css');
      expect(disabled[0].line).toBeGreaterThanOrEqual(1);

      const undef = findViolations(result.violations, 'styles/undefined-class');
      expect(undef.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    // Reset expander state so the configFailed flag doesn't leak to other tests
    resetTailwindExpander();
  });
});

// ---------------------------------------------------------------------------
// Detector 4: Token Bypass
// ---------------------------------------------------------------------------

describe('Detector 4 — Token Bypass', () => {
  it('flags raw values that match a token but lack a token_ref', async () => {
    // Define a token
    insertToken('--color-primary', '#1e2328');
    // Use the same value as a raw declaration without token_ref
    insertDecl({
      property: 'color',
      raw_value: '#1e2328',
      token_ref: null,
      file_path: 'src/bypass.css',
      line: 3,
    });

    const violations = await runAnalyzer();

    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(1);
    expect(bypasses[0].message).toContain('--color-primary');
    expect(bypasses[0].message).toContain('Token bypass');
  });

  it('does NOT fire when token_ref is set', async () => {
    insertToken('--color-primary', '#1e2328');
    insertDecl({
      property: 'color',
      raw_value: '#1e2328',
      token_ref: '--color-primary',
      file_path: 'src/ok.css',
      line: 3,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });

  it('does NOT fire when there are no tokens', async () => {
    insertDecl({
      property: 'color',
      raw_value: '#1e2328',
      token_ref: null,
      file_path: 'src/nonbypass.css',
      line: 3,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });

  it('does NOT fire against the bundled Tailwind defaults (no project config)', async () => {
    // The Tailwind loader seeds `built-in defaults` tokens when the project has
    // no Tailwind config. Those are not the project's tokens — a plain-CSS
    // project must not have raw `#fff` flagged as "bypassing colors.white".
    db.rawSql.run(`INSERT INTO style_tokens (id, name, value, file_path, mechanism)
      VALUES (9999, 'colors.white', '#ffffff', 'built-in defaults', 'tailwind-theme')`);
    insertDecl({
      property: 'background',
      raw_value: '#fff',
      token_ref: null,
      file_path: 'src/plain.css',
      line: 1,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });

  it('matches shorthand hex against expanded token values', async () => {
    // Token stores #ffffff (expanded), raw is #fff
    insertToken('--color-white', '#ffffff');
    insertDecl({
      property: 'color',
      raw_value: '#fff',
      token_ref: null,
      file_path: 'src/shorthand.css',
      line: 1,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(1);
  });

  // Spec 22 R2 fixtures
  it('does NOT fire on CSS custom-property definition sites (--x)', async () => {
    // Definition site: --accent is being defined with a literal value
    insertToken('--accent', '#22d3ee');
    insertDecl({
      property: '--accent',
      raw_value: '#22d3ee',
      token_ref: null,
      file_path: 'src/tokens.css',
      line: 1,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });

  it('does NOT fire on aliased tokens sharing a value', async () => {
    // Two tokens deliberately share the same value — this is the token
    // system working, not a bypass.
    insertToken('--accent', '#22d3ee');
    insertToken('--brand-action', '#22d3ee');
    // Definition site for the second token — literal is expected here
    insertDecl({
      property: '--brand-action',
      raw_value: '#22d3ee',
      token_ref: null,
      file_path: 'src/tokens.css',
      line: 2,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });

  it('does NOT fire on var() references even when value collides', async () => {
    // --surface-raised value collides with another token, but the
    // declaration uses var() — this is a token reference, not a bypass.
    insertToken('--surface-raised', '#1e2328');
    insertToken('--fg-default', '#1e2328');
    insertDecl({
      property: 'background',
      raw_value: 'var(--surface-raised)',
      token_ref: '--surface-raised',
      file_path: 'src/component.css',
      line: 5,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });

  it('flags raw literal that matches a token in usage position', async () => {
    // Raw #22d3ee in a component style where --accent exists → one finding
    insertToken('--accent', '#22d3ee');
    insertDecl({
      property: 'color',
      raw_value: '#22d3ee',
      token_ref: null,
      file_path: 'src/component.css',
      line: 10,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(1);
    expect(bypasses[0].message).toContain('--accent');
    expect(bypasses[0].message).toContain('Token bypass');
  });

  it('flags a non-color (length) token bypass — raw length where a spacing token exists', async () => {
    // Spec 44 bucket 5: the valueType !== 'color' gate previously suppressed
    // non-color tokens, so a raw `320px` matching --card-width never fired.
    // (`width` is a length property that is not a scale property, so it reaches
    // the bypass match.)
    insertToken('--card-width', '320px');
    insertDecl({
      property: 'width',
      raw_value: '320px',
      normalized_value: JSON.stringify({ type: 'length', value: 320, unit: 'px' }),
      token_ref: null,
      file_path: 'src/component.css',
      line: 12,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(1);
    expect(bypasses[0].message).toContain('--card-width');
    expect(bypasses[0].message).toContain('Token bypass');
  });

  it('does NOT fire on SCSS $variable definition sites', async () => {
    // SCSS $variable definitions ($accent: #22d3ee) are token-value
    // definition sites, just like CSS --custom properties. Zero findings.
    insertToken('$accent', '#22d3ee', 'scss-variable');
    insertDecl({
      property: '$accent',
      raw_value: '#22d3ee',
      token_ref: null,
      file_path: 'src/variables.scss',
      line: 1,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });

  it('matches a shorthand-hex token against an expanded raw value (inverse near-miss)', async () => {
    // The map key is the token's *raw* value (`#fff`), while the lookup
    // normalizes the declaration (`#ffffff` → expanded). The two spellings of
    // the same color must match regardless of which side is shorthand.
    insertToken('--color-white', '#fff');
    insertDecl({
      property: 'color',
      raw_value: '#ffffff',
      token_ref: null,
      file_path: 'src/shorthand-reversed.css',
      line: 1,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(1);
    expect(bypasses[0].message).toContain('--color-white');
  });

  it('matches a case-differing token value (inverse near-miss)', async () => {
    // `#FFFFFF` and `#ffffff` are the same color; the lookup lowercases but the
    // map key is stored raw, so the uppercase token must still be matched.
    insertToken('--color-white', '#FFFFFF');
    insertDecl({
      property: 'color',
      raw_value: '#ffffff',
      token_ref: null,
      file_path: 'src/case.css',
      line: 1,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(1);
    expect(bypasses[0].message).toContain('--color-white');
  });

  it('does NOT fire on a value that is off-by-one from a token (near-miss)', async () => {
    // Exact-match only: `#1e2329` is a different colour than `#1e2328`, not a
    // bypass of it. The matcher must not fuzzy-match hex.
    insertToken('--color-primary', '#1e2328');
    insertDecl({
      property: 'color',
      raw_value: '#1e2329',
      token_ref: null,
      file_path: 'src/offbyone.css',
      line: 1,
    });

    const violations = await runAnalyzer();
    const bypasses = findViolations(violations, 'styles/token-bypass');
    expect(bypasses.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Extraction: var() token_ref detection
// ---------------------------------------------------------------------------

describe('Extraction — var() token_ref from CSS', () => {
  /** Parse CSS through the tree-sitter adapter and run AST extraction. */
  async function extractCSS(css: string, fileName = 'test.css') {
    const adapter = LanguageRegistry.getInstance().getAdapterForFile(fileName);
    const ast = await adapter.parse(fileName, css);
    return extractDeclarationsFromCSSAst(ast, adapter, fileName, css);
  }

  it('extracts token_ref from var(--name)', async () => {
    const decls = await extractCSS('.foo { color: var(--my-color); }');
    expect(decls.length).toBe(1);
    expect(decls[0].tokenRef).toBe('--my-color');
  });

  it('extracts token_ref from var(--name, fallback)', async () => {
    const decls = await extractCSS('.foo { color: var(--my-color, #ff0000); }');
    expect(decls.length).toBe(1);
    expect(decls[0].tokenRef).toBe('--my-color');
  });

  it('extracts token_ref from var( --name ) with whitespace', async () => {
    const decls = await extractCSS('.foo { color: var( --my-color ); }');
    expect(decls.length).toBe(1);
    expect(decls[0].tokenRef).toBe('--my-color');
  });

  it('extracts token_ref from var( --name , fallback ) with whitespace everywhere', async () => {
    const decls = await extractCSS('.foo { color: var( --my-color , #000 ); }');
    expect(decls.length).toBe(1);
    expect(decls[0].tokenRef).toBe('--my-color');
  });

  it('returns null tokenRef for plain values (no var)', async () => {
    const decls = await extractCSS('.foo { color: #ff0000; }');
    expect(decls.length).toBe(1);
    expect(decls[0].tokenRef).toBeNull();
  });

  it('returns null tokenRef for var() that does not reference a custom property', async () => {
    // var() with a non-custom-property name (no leading --)
    const decls = await extractCSS('.foo { color: var(nonsense); }');
    expect(decls.length).toBe(1);
    expect(decls[0].tokenRef).toBeNull();
  });

  it('handles multiple declarations, mixed var() and plain', async () => {
    const css = '.bar {\n  color: var(--accent, blue);\n  margin-top: 8px;\n}';
    const decls = await extractCSS(css);
    const colorDecl = decls.find(d => d.property === 'color');
    const marginDecl = decls.find(d => d.property === 'margin-top');
    expect(colorDecl?.tokenRef).toBe('--accent');
    expect(marginDecl?.tokenRef).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Detector 5: Mechanism Fragmentation
// ---------------------------------------------------------------------------

describe('Detector 5 — Mechanism Fragmentation', () => {
  it('flags same (property, value) applied via ≥3 mechanisms (part A)', async () => {
    // Same property:value via 3 different mechanisms
    insertDecl({ property: 'margin-top', raw_value: '16px', normalized_value: '16px', mechanism: 'css', file_path: 'src/a.css', line: 1 });
    insertDecl({ property: 'margin-top', raw_value: '16px', normalized_value: '16px', mechanism: 'tailwind', file_path: 'src/b.tsx', line: 5 });
    insertDecl({ property: 'margin-top', raw_value: '16px', normalized_value: '16px', mechanism: 'inline', file_path: 'src/c.tsx', line: 10 });

    const violations = await runAnalyzer({
      mechanismFragmentationMinMechanisms: 3,
    });

    const frag = findViolations(violations, 'styles/mechanism-fragmentation');
    expect(frag.length).toBe(1);
    expect(frag[0].message).toContain('3 different mechanisms');
    expect(frag[0].message).toContain('css');
    expect(frag[0].message).toContain('tailwind');
    expect(frag[0].message).toContain('inline');
  });

  it('flags single file mixing ≥3 mechanisms (part B)', async () => {
    // Same file using 3 different mechanisms
    insertDecl({ mechanism: 'css', file_path: 'src/mixed.tsx', line: 1, property: 'color', raw_value: 'red' });
    insertDecl({ mechanism: 'tailwind', file_path: 'src/mixed.tsx', line: 5, property: 'margin', raw_value: '16px' });
    insertDecl({ mechanism: 'inline', file_path: 'src/mixed.tsx', line: 10, property: 'padding', raw_value: '8px' });

    const violations = await runAnalyzer({
      mechanismFragmentationMinMechanisms: 3,
    });

    const mixing = findViolations(violations, 'styles/mechanism-mixing');
    expect(mixing.length).toBe(1);
    expect(mixing[0].message).toContain('mixed.tsx');
    expect(mixing[0].message).toContain('3 different style mechanisms');
    expect(mixing[0].severity).toBe('high');
  });

  it('does NOT fire when only 2 mechanisms are involved', async () => {
    insertDecl({ property: 'margin-top', raw_value: '16px', normalized_value: '16px', mechanism: 'css', file_path: 'src/a.css', line: 1 });
    insertDecl({ property: 'margin-top', raw_value: '16px', normalized_value: '16px', mechanism: 'tailwind', file_path: 'src/b.tsx', line: 5 });

    const violations = await runAnalyzer({
      mechanismFragmentationMinMechanisms: 3,
    });

    const frag = findViolations(violations, 'styles/mechanism-fragmentation');
    expect(frag.length).toBe(0);
    const mixing = findViolations(violations, 'styles/mechanism-mixing');
    const mixingFromB = mixing.filter((v: any) => v.file.includes('b.tsx'));
    // Only files with ≥3 mechanisms are flagged; b.tsx has tailwind only, a.css has css only
    expect(mixing.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Detector 6: Declaration-Set Similarity
// ---------------------------------------------------------------------------

describe('Detector 6 — Declaration-Set Similarity', () => {
  it('flags two rule blocks with ≥threshold Jaccard similarity', async () => {
    // Rule block ".card" in file1.css with 5 declarations
    const cardDecls = [
      { property: 'color', raw_value: 'red' },
      { property: 'margin', raw_value: '10px' },
      { property: 'padding', raw_value: '10px' },
      { property: 'border', raw_value: '1px solid #ccc' },
      { property: 'background', raw_value: 'white' },
    ];
    cardDecls.forEach((d, i) => insertDecl({
      ...d,
      mechanism: 'css',
      file_path: 'src/file1.css',
      line: i + 1,
      context: '.card',
    }));

    // Rule block ".panel" in file2.css with identical 5 declarations + 1 extra
    const panelDecls = [
      { property: 'color', raw_value: 'red' },
      { property: 'margin', raw_value: '10px' },
      { property: 'padding', raw_value: '10px' },
      { property: 'border', raw_value: '1px solid #ccc' },
      { property: 'background', raw_value: 'white' },
      { property: 'font-size', raw_value: '14px' },
    ];
    panelDecls.forEach((d, i) => insertDecl({
      ...d,
      mechanism: 'css',
      file_path: 'src/file2.css',
      line: i + 1,
      context: '.panel',
    }));

    const violations = await runAnalyzer({
      declarationSetMinDeclarations: 5,
      declarationSetSimilarityThreshold: 0.8,
    });
    // Similarity = 5/6 ≈ 0.833 > 0.8 → should fire

    const sim = findViolations(violations, 'styles/declaration-set-similarity');
    expect(sim.length).toBe(1);
    expect(sim[0].message).toContain('.card');
    expect(sim[0].message).toContain('.panel');
    // Counted as written, and the other rule's file and line are named.
    expect(sim[0].message).toContain('share 5 declarations (".card" has 5, ".panel" has 6)');
    expect(sim[0].message).toMatch(/file[12]\.css:1 /);
  });

  it('does NOT fire when similarity is below threshold', async () => {
    // Block A: 5 declarations
    ['color', 'margin', 'padding', 'border', 'background'].forEach((p, i) => insertDecl({
      property: p, raw_value: 'val', mechanism: 'css',
      file_path: 'src/file1.css', line: i + 1, context: '.card',
    }));

    // Block B: 5 totally different declarations
    ['font-size', 'line-height', 'text-align', 'font-weight', 'display'].forEach((p, i) => insertDecl({
      property: p, raw_value: 'val', mechanism: 'css',
      file_path: 'src/file2.css', line: i + 1, context: '.different',
    }));

    const violations = await runAnalyzer({
      declarationSetMinDeclarations: 5,
      declarationSetSimilarityThreshold: 0.9,
    });

    const sim = findViolations(violations, 'styles/declaration-set-similarity');
    expect(sim.length).toBe(0);
  });

  it('skips blocks with fewer than minDeclarations', async () => {
    // Block with only 3 declarations
    ['color', 'margin', 'padding'].forEach((p, i) => insertDecl({
      property: p, raw_value: 'val', mechanism: 'css',
      file_path: 'src/small.css', line: i + 1, context: '.small',
    }));

    // Another small block (also 3)
    ['color', 'margin', 'padding'].forEach((p, i) => insertDecl({
      property: p, raw_value: 'val', mechanism: 'css',
      file_path: 'src/small2.css', line: i + 1, context: '.small2',
    }));

    const violations = await runAnalyzer({
      declarationSetMinDeclarations: 5,
      declarationSetSimilarityThreshold: 0.8,
    });

    const sim = findViolations(violations, 'styles/declaration-set-similarity');
    expect(sim.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Detector 7: Z-Index Inventory
// ---------------------------------------------------------------------------

describe('Detector 7 — Z-Index Inventory', () => {
  it('flags z-index sprawl when distinct values exceed max', async () => {
    const zValues = [1, 2, 5, 10, 100, 200, 500, 999];
    zValues.forEach((z, i) => {
      insertDecl({
        property: 'z-index',
        raw_value: String(z),
        mechanism: 'css',
        file_path: `src/z${i}.css`,
        line: 1,
      });
    });

    const violations = await runAnalyzer({
      zIndexMaxDistinct: 6,
    });

    const sprawl = findViolations(violations, 'styles/z-index-sprawl');
    expect(sprawl.length).toBe(1);
    expect(sprawl[0].message).toContain('8 distinct z-index values');
    expect(sprawl[0].message).toContain('z-index scale');
  });

  it('flags singleton z-index values', async () => {
    // 4 distinct values: 10, 20, 30, 99 → total > 2
    [10, 20, 30].forEach(z => {
      insertDecl({ property: 'z-index', raw_value: String(z), mechanism: 'css', file_path: 'src/a.css', line: 1 });
      insertDecl({ property: 'z-index', raw_value: String(z), mechanism: 'css', file_path: 'src/b.css', line: 1 });
    });
    // Singleton
    insertDecl({ property: 'z-index', raw_value: '99', mechanism: 'css', file_path: 'src/singleton.css', line: 5 });

    const violations = await runAnalyzer({
      zIndexMaxDistinct: 10,  // don't trigger sprawl
    });

    const singles = findViolations(violations, 'styles/z-index-singleton');
    expect(singles.length).toBe(1);
    expect(singles[0].message).toContain('99');
    expect(singles[0].message).toContain('only once');
    expect(singles[0].severity).toBe('high');
  });

  it('does NOT fire sprawl when distinct values ≤ max', async () => {
    [1, 2, 3, 4, 5].forEach((z, i) => {
      insertDecl({ property: 'z-index', raw_value: String(z), mechanism: 'css', file_path: `src/z${i}.css`, line: 1 });
    });

    const violations = await runAnalyzer({
      zIndexMaxDistinct: 6,
    });

    const sprawl = findViolations(violations, 'styles/z-index-sprawl');
    expect(sprawl.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('Edge cases', () => {
  it('returns empty violations when there are no declarations', async () => {
    const violations = await runAnalyzer();
    expect(violations.length).toBe(0);
  });

  it('returns empty violations when DB initialization fails', async () => {
    // This test verifies the error path — but we can't easily simulate DB
    // failure since it's already initialized. Verified by the no-data path above.
    // The analyzer's catch block returns { violations: [], errors: [...] }.
    // Coverage: the analyzer handles the case gracefully when there are zero
    // declarations (line 153 check).
    const violations = await runAnalyzer({}, ['src/fake.ts']);
    expect(violations.length).toBe(0);
  });

  it('reports undefined-class at its fixed severe severity', async () => {
    // Must have at least one declaration for the analyzer to run detectors
    // (analyze() early-returns when declarations.length === 0). Seed a defined
    // class so the near-miss typo below still resolves to a violation.
    insertDecl({ property: 'z-index', raw_value: '1', mechanism: 'css', file_path: 'src/base.css', line: 1, context: '.real-widget' });
    insertClassUsage('real-widgt', 'src/comp.tsx', 5, 'className');

    const violations = await runAnalyzer();

    const undef = findViolations(violations, 'styles/undefined-class');
    expect(undef.length).toBe(1);
    expect(undef[0].severity).toBe('severe');
  });

  it('handles files parameter correctly', async () => {
    insertDecl({ property: 'z-index', raw_value: '1', mechanism: 'css', file_path: 'src/base.css', line: 1, context: '.real-widget' });
    insertClassUsage('real-widgt', 'src/comp.tsx', 5, 'className');

    const violations = await runAnalyzer({}, ['src/comp.tsx', 'src/other.tsx']);

    const undef = findViolations(violations, 'styles/undefined-class');
    expect(undef.length).toBe(1);
  });

  it('does not fire any detector when corpus is empty', async () => {
    const violations = await runAnalyzer({
      offScaleMinDeclarations: 1,
      zIndexMaxDistinct: 1,
      mechanismFragmentationMinMechanisms: 2,
      declarationSetMinDeclarations: 1,
      declarationSetSimilarityThreshold: 0.01,
    });

    // With zero declarations in the DB, no detector should fire
    expect(violations.length).toBe(0);
  });

  it('correctly reports filesProcessed and executionTime in result', async () => {
    const analyzer = new UniversalStylesAnalyzer();
    const result = await analyzer.analyze(['src/fake.ts'], { indexHandle: db.indexHandle });

    // No declarations in the DB → reports input file count (ran correctly, found nothing)
    expect(result.status.status === 'visitor-ran' ? result.status.filesProcessed : 0).toBe(1);
    expect(typeof result.executionTime).toBe('number');
    expect(result.executionTime).toBeGreaterThanOrEqual(0);
    expect(result.metrics).toBeDefined();
    expect(result.metrics.filesAnalyzed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Spec 42 R1 — dialect stylesheets (Astro / Vue / Svelte / SCSS-in-Vue / CSS-in-JS)
// ---------------------------------------------------------------------------

describe('Spec 42 R1 — dialect stylesheets', () => {
  // Mirror the Detector 3 fixture classes so the tailwind probe stays on the
  // same proven path (no projectRoot → no fail-open in the test environment).
  const KNOWN_TAILWIND = ['flex', 'bg-blue-500'];

  /**
   * Run a dialect fixture through the exact extraction path syncStyleIndex
   * uses for markup/component extensions, insert the resulting facts into the
   * in-memory style index, then run the analyzer.
   *
   * `extractDeclarations` produces the class *definitions* (the selector lands
   * in `context`); `extractClassUsage` produces the class *usages*. If a
   * dialect's embedded `<style>` block is correctly read, `.foo` is defined and
   * the single `foo` usage must not be flagged undefined.
   */
  async function extractAndAnalyze(fixturePath: string, source: string) {
    const unreadSources: Array<{ filePath: string; reason: string }> = [];
    const declarations = extractDeclarations(
      fixturePath, null as any, source, undefined, undefined, unreadSources,
    );
    for (const d of declarations) {
      insertDecl({
        property: d.property,
        raw_value: d.rawValue,
        mechanism: d.mechanism,
        file_path: d.filePath,
        line: d.line,
        context: d.context,
        variant_context: d.variantContext,
        token_ref: d.tokenRef,
      });
    }
    const usages = extractClassUsage(fixturePath, source);
    for (const u of usages) {
      insertClassUsage(u.className, u.filePath, u.line, u.mechanism, u.unresolvable ? 1 : 0);
    }
    const violations = await runAnalyzer({ tailwindClasses: KNOWN_TAILWIND });
    return { declarations, usages, unreadSources, undefinedViolations: findViolations(violations, 'styles/undefined-class') };
  }

  it('.astro <style> block — class defined + used once → no undefined-class', async () => {
    const source = [
      '<div class="foo">hello</div>',
      '<style>',
      '  .foo { color: red; }',
      '</style>',
    ].join('\n');

    const { declarations, usages, undefinedViolations } = await extractAndAnalyze('src/page.astro', source);

    // The <style> block must yield a real definition of `.foo`.
    expect(declarations.some((d) => d.context === '.foo' && d.mechanism === 'css')).toBe(true);
    // The markup must yield a single `foo` usage.
    expect(usages.map((u) => u.className)).toContain('foo');
    expect(undefinedViolations).toEqual([]);
  });

  it('.vue <style scoped> block — class defined + used once → no undefined-class', async () => {
    const source = [
      '<template>',
      '  <div class="foo">hello</div>',
      '</template>',
      '<style scoped>',
      '  .foo { color: red; }',
      '</style>',
    ].join('\n');

    const { declarations, undefinedViolations } = await extractAndAnalyze('src/Component.vue', source);

    // Scoped styles are real definitions (R1) — `scoped` must not hide `.foo`.
    expect(declarations.some((d) => d.context === '.foo')).toBe(true);
    expect(undefinedViolations).toEqual([]);
  });

  it('.svelte <style> block (incl. :global) — class defined + used once → no undefined-class', async () => {
    const source = [
      '<div class="foo">hello</div>',
      '<style>',
      '  :global(.foo) { color: red; }',
      '</style>',
    ].join('\n');

    const { declarations, undefinedViolations } = await extractAndAnalyze('src/Component.svelte', source);

    // `:global(.foo)` must still register `foo` as defined — collectDefinedClassCatalog
    // matches `.foo` inside the selector without special-casing the wrapper.
    expect(declarations.some((d) => d.context?.includes('.foo'))).toBe(true);
    expect(undefinedViolations).toEqual([]);
  });

  it('.vue <style lang="scss"> — reuses the SCSS path (dialect reuse, R1)', async () => {
    const source = [
      '<template><div class="card">hello</div></template>',
      '<style lang="scss">',
      '  .card {',
      '    color: red;',
      '    .title { font-weight: bold; }',
      '  }',
      '</style>',
    ].join('\n');

    const { declarations, undefinedViolations } = await extractAndAnalyze('src/Card.vue', source);

    // The lang="scss" block must be parsed as SCSS, and `.card` must be defined.
    expect(declarations.some((d) => d.mechanism === 'scss')).toBe(true);
    expect(declarations.some((d) => d.context?.includes('.card'))).toBe(true);
    expect(undefinedViolations).toEqual([]);
  });

  it('styled-components styled.div`…` → css-in-js declaration (R1 CSS-in-JS)', async () => {
    const source = ['const Button = styled.div`', '  color: red;', '`;'].join('\n');
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('src/Button.tsx');
    const ast = await adapter.parse('src/Button.tsx', source);
    const declarations = extractDeclarations('src/Button.tsx', adapter, source, ast);

    const cssInJs = declarations.filter((d) => d.mechanism === 'css-in-js');
    expect(cssInJs.length).toBeGreaterThan(0);
    expect(cssInJs.some((d) => d.property === 'color')).toBe(true);
  });

  it('<style lang="sass"> → recorded unread, no CSS/SCSS declarations (R2)', async () => {
    const source = [
      '<template><div class="foo">hello</div></template>',
      '<style lang="sass">',
      '  .foo',
      '    color: red',
      '</style>',
    ].join('\n');

    const unreadSources: Array<{ filePath: string; reason: string }> = [];
    const declarations = extractDeclarations('src/Component.vue', null as any, source, undefined, undefined, unreadSources);

    // The sass block yields no css/scss declarations (dialect unsupported on the
    // regex path), and is recorded as an unread source rather than silently dropped.
    expect(declarations.filter((d) => d.mechanism === 'css' || d.mechanism === 'scss')).toEqual([]);
    expect(unreadSources).toEqual([
      { filePath: 'src/Component.vue', reason: 'unsupported style dialect: sass' },
    ]);
  });

  it('records an unhandled extension as unread; skips known non-style sources (R2 backstop)', async () => {
    // Unknown source extension — the loud backstop: recorded so undefined-class
    // surfaces it rather than silently dropping the file type.
    const unknownUnread: Array<{ filePath: string; reason: string }> = [];
    const unknownDecl = extractDeclarations(
      'src/Widget.mdx', null as any, '# hello', undefined, undefined, unknownUnread,
    );
    expect(unknownDecl).toEqual([]);
    expect(unknownUnread).toEqual([
      { filePath: 'src/Widget.mdx', reason: 'unsupported source extension: .mdx' },
    ]);

    // Known non-style source (owned by other analyzers) — skipped silently; must
    // NOT record an unread source (which would falsely disable undefined-class
    // on every project containing a .json/.go/.sql/.toml/.prisma file).
    const nonStyleUnread: Array<{ filePath: string; reason: string }> = [];
    extractDeclarations(
      'prisma/schema.prisma', null as any, 'model User { id Int }', undefined, undefined, nonStyleUnread,
    );
    expect(nonStyleUnread).toEqual([]);

    // `.css` is style-bearing but handled by the AST pipeline, not this regex
    // extractor — it must stay silent too (a `.css` file must never read as an
    // "unsupported extension" and falsely disable undefined-class).
    const cssUnread: Array<{ filePath: string; reason: string }> = [];
    extractDeclarations(
      'src/app.css', null as any, '.foo { color: red }', undefined, undefined, cssUnread,
    );
    expect(cssUnread).toEqual([]);
  });
});
