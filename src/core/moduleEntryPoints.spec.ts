import { describe, it, expect } from 'vitest';
import { isEntryPointFile } from './moduleEntryPoints.js';

describe('isEntryPointFile: Cypress support files', () => {
  it("Cypress's default supportFile for e2e and component testing is an entry point", () => {
    expect(isEntryPointFile('/repo/frontend/cypress/support/component.ts')).toBe(true);
    expect(isEntryPointFile('/repo/cypress/support/e2e.js')).toBe(true);
    expect(isEntryPointFile('/repo/cypress/support/component.tsx')).toBe(true);
  });

  it('a component.ts or e2e.ts anywhere else is not', () => {
    expect(isEntryPointFile('/repo/src/support/component.ts')).toBe(false);
    expect(isEntryPointFile('/repo/cypress/support/commands.ts')).toBe(false);
    expect(isEntryPointFile('/repo/src/e2e.ts')).toBe(false);
  });
});
