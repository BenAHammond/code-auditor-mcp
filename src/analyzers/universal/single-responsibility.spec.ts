/**
 * #128 — `solid/single-responsibility` mixed-concern detection.
 *
 * The rule historically fired only on size (parameter count, line count). This
 * spec pins the new semantic signal: a function that spans three or more
 * unrelated concern categories (data access, messaging, logging, rendering) is
 * a god-function even when it is short, while a cohesive pipeline (fetch →
 * shape) is one concern. Each case runs through the real analyzer.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../../languages/index.js';
import { parseFile } from '../../languages/adapterBridge.js';
import type { LanguageAdapter } from '../../languages/types.js';
import { DEFAULT_SOLID_CONFIG } from '../../config/solidConfig.js';
import { solidViolations } from '../../__tests__/helpers/solidFindings.js';
import type { ThresholdValues } from '../../phase/types.js';

let adapter: LanguageAdapter;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  adapter = LanguageRegistry.getInstance().getAdapterForFile('test.ts')!;
  if (!adapter) throw new Error('TypeScript adapter not registered');
}, 30_000);

async function allViolations(code: string, name: string) {
  const ast = parseFile(`${name}.ts`, code)!;
  if (!ast) throw new Error(`Failed to parse ${name}.ts`);
  return (await solidViolations(code, `${name}.ts`, DEFAULT_SOLID_CONFIG as ThresholdValues));
}

async function srpViolations(code: string, name: string) {
  const violations = await allViolations(code, name);
  return violations.filter((v: any) => v.rule === 'solid/single-responsibility');
}

describe('single-responsibility — mixed-concern detection (#128)', () => {
  it('flags the registry invalid handler (db + email + log + render + audit + notify)', async () => {
    const code = `function handler(req) {
  const user = db.find(req.id);
  sendEmail(user);
  logEvent(req);
  render(user);
  audit(user);
  notify(user);
}`;
    const violations = await srpViolations(code, 'handler');
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0].severity).toBe('high');
    expect(violations[0].resolution.action).toBe('split-function');
    expect(violations[0].message).toContain('messaging');
    expect(violations[0].message).toContain('rendering');
    // logging and transformation are annotation/glue, not reasons for the split,
    // so they must not be listed as the unrelated concerns.
    expect(violations[0].message).not.toContain('logging');
    expect(violations[0].message).not.toContain('transformation');
  });

  it('does not flag the near-miss parse (trim + split only)', async () => {
    const code = `function parse(input) {
  return input.trim().split(",");
}`;
    const violations = await srpViolations(code, 'parse');
    expect(violations).toHaveLength(0);
  });

  it('does not flag a repository method (query + map = load-and-shape)', async () => {
    const code = `async function findByGuild(guild: string) {
  const rows = await query('SELECT * FROM heroes WHERE guild = $1');
  return rows.map((row) => ({ id: row.id }));
}`;
    const violations = await srpViolations(code, 'find-by-guild');
    expect(violations).toHaveLength(0);
  });

  it('does not flag a fetch that logs progress (logging is annotation, not a concern)', async () => {
    const code = `async function load() {
  const data = await fetch('/api/items');
  logEvent('loaded');
  return data;
}`;
    const violations = await srpViolations(code, 'load');
    expect(violations).toHaveLength(0);
  });

  it('flags two irreducible concerns (db.save + sendEmail); logging is annotation', async () => {
    const code = `function notifyUser(user) {
  db.save(user);
  sendEmail(user.email);
  logEvent('notified');
}`;
    const violations = await srpViolations(code, 'notify-user');
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0].message).toContain('data access');
    expect(violations[0].message).toContain('messaging');
    expect(violations[0].message).not.toContain('logging');
  });

  it('does not flag a shape-then-send pipeline (transform + publish = one job)', async () => {
    const code = `async function submit(items) {
  const shaped = items.map((i) => ({ ...i, ts: 1 }));
  publish('items.ready', shaped);
  return shaped;
}`;
    const violations = await srpViolations(code, 'submit');
    expect(violations).toHaveLength(0);
  });

  it('does not flag a shape-then-render pipeline (transform + render = one job)', async () => {
    const code = `function view(data) {
  const rows = data.filter((r) => r.active).map((r) => ({ id: r.id, label: r.name }));
  return render(rows);
}`;
    const violations = await srpViolations(code, 'view');
    expect(violations).toHaveLength(0);
  });

  it('does not treat a nested callback\'s calls as the outer function\'s concerns', async () => {
    // The outer function only queries + maps (load-and-shape). The `.map`
    // callback *sends* each row — that belongs to the callback, not to the
    // outer function, so it must not push the outer function over the threshold.
    const code = `async function deliverAll() {
  const rows = await query('SELECT email FROM users');
  return rows.map((row) => sendEmail(row.email));
}`;
    const violations = await srpViolations(code, 'deliver-all');
    expect(violations).toHaveLength(0);
  });

  it('does not flag a cohesive 230-line handler (near-miss for the old line-count proxy)', async () => {
    // Spec-49 near-miss. The old `single-responsibility` fired on line count, so
    // any long function was a "responsibility" violation. This function is long
    // enough to trip the 2026-09-12 `maxLinesPerMethod` (200) but does a single
    // cohesive job — a straight-line accumulation with no cross-cutting calls.
    // The honest size rule `function-length` still fires on it;
    // `solid/single-responsibility` must stay silent because there is no mixed
    // concern.
    const body: string[] = [];
    for (let i = 1; i <= 230; i++) body.push(`  total = total + step${i};`);
    const code = `function accumulate(steps) {\n  let total = 0;\n${body.join('\n')}\n  return total;\n}`;
    const violations = await allViolations(code, 'accumulate');
    const rules = violations.map((v: any) => v.rule);
    expect(rules).not.toContain('solid/single-responsibility');
    expect(rules).toContain('function-length');
  });

  it('flags a short function mixing four concerns (inverse near-miss the old line-count proxy missed)', async () => {
    // Spec-49 inverse near-miss. The old `single-responsibility` only fired on
    // size, so a short function doing four unrelated jobs slipped through. This
    // function is short enough that `function-length` stays silent, but it spans
    // data access + transformation, messaging, logging, and rendering — four
    // concern groups — so `solid/single-responsibility` must fire.
    const code = `function processOrder(order) {
  const items = db.query('SELECT * FROM items WHERE order_id = $1', order.id);
  const shaped = items.map((r) => ({ id: r.id, price: r.price, qty: r.qty }));
  const total = shaped.reduce((sum, r) => sum + r.price * r.qty, 0);
  const discount = total > 100 ? total * 0.1 : 0;
  const finalTotal = total - discount;
  const receipt = { order: order.id, items: shaped, total: finalTotal };
  const html = render(receipt);
  sendEmail(order.email, 'Your receipt', html);
  audit('order_processed', { id: order.id, total: finalTotal });
  logEvent('order.completed', { id: order.id });
  const count = shaped.length;
  const average = count > 0 ? finalTotal / count : 0;
  const summary = { count, average, discounted: discount > 0 };
  const out = { html, summary };
  return out;
}`;
    const violations = await allViolations(code, 'process-order');
    const rules = violations.map((v: any) => v.rule);
    expect(rules).toContain('solid/single-responsibility');
    expect(rules).not.toContain('function-length');
  });
});
