/** The import-statement reader classifies a type-only import by its form, not as a default binding named `type`. */
import { describe, it, expect } from 'vitest';
import { parseFileImports } from './importStatements.js';

/** [form, localNames] of each import in `content`. */
const forms = (content: string) => parseFileImports(content).map((i) => [i.form, i.localNames]);

describe('type-only named import is named', () => {
  it('reads `import type { QueryClient }` as a named import', () => {
    expect(forms("import type { QueryClient } from '@tanstack/react-query'\n")).toEqual([['named', ['QueryClient']]]);
  });

  it('reads a multi-line `import type { … }` as a named import', () => {
    expect(forms("import type {\n  A,\n  B as C,\n} from './m'\n")).toEqual([['named', ['A', 'C']]]);
  });
});

describe('type-only default and namespace keep their form', () => {
  it('reads `import type React` as default and `import type * as T` as namespace', () => {
    expect(forms("import type React from 'react'\nimport type * as T from './t'\n")).toEqual([['default', ['React']], ['namespace', ['T']]]);
  });
});

describe('a default binding named type is still default', () => {
  it('reads `import type from` as a default import of `type`', () => {
    expect(forms("import type from './type'\n")).toEqual([['default', ['type']]]);
  });
});
