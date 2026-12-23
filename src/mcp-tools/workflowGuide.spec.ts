/**
 * The workflow guide (`guide.get`) hands agents config to apply with
 * `config set`. Every example it recommends must be config the analyzers
 * actually have, and `config set` refuses a key they do not have.
 */
import { describe, it, expect } from 'vitest';
import { WORKFLOW_SCENARIOS } from './workflowGuide.js';
import { validateAnalyzerConfig } from '../config/configLoader.js';

/** Every `config set` step in the guide, labelled scenario/step. */
function configSetSteps(): { label: string; analyzer: string; config: unknown }[] {
  const out: { label: string; analyzer: string; config: unknown }[] = [];
  for (const [name, scenario] of Object.entries(WORKFLOW_SCENARIOS)) {
    for (const step of scenario.steps) {
      const p = step.parameters as Record<string, unknown> | undefined;
      if (step.tool !== 'config' || p?.action !== 'set') continue;
      out.push({ label: `${name}#${step.order}`, analyzer: String(p.analyzerName), config: p.config });
    }
  }
  return out;
}

describe('workflow guide — recommended config', () => {
  it('the guide recommends at least one config (non-vacuous)', () => {
    expect(configSetSteps().length).toBeGreaterThan(0);
  });

  it.each(configSetSteps())('$label validates', ({ analyzer, config }) => {
    expect(validateAnalyzerConfig(analyzer, config)).toEqual([]);
  });

  it('a key the analyzer does not have is refused, by name', () => {
    const errors = validateAnalyzerConfig('solid', { maxUnrelatedResponsibilities: 3 });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('maxUnrelatedResponsibilities');
  });
});
