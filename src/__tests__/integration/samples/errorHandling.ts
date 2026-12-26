/**
 * conventions/error-handling, one shape per case, end to end. The shape is read
 * from the function's syntax by its language: Go returns the error (`return …,
 * err`, wrapped with `%w` or `errors.Wrap`: propagate), formats it into a new
 * one without `%w` (opaque-wrap), or panics; TypeScript catches in try/catch,
 * chains `.catch()`, or tests `if (err)`. A body holding two shapes, or only
 * text that looks like one (`"try {"` in a string), has no shape and is not
 * judged. Replaces the detectErrorHandlingShape unit spec.
 */
import { conventionCorpus } from '../../../analyzers/ruleRegistry.js';
import type { CaseSample, CaseSamples } from './types.js';

/** Every Go loader returns its error to the caller. */
const GO_PROPAGATE_CORPUS = {
  ...conventionCorpus((n, N) =>
    `package store\n\n// Load${N} reads one ${n}.\nfunc Load${N}(id string) (string, error) {\n\tv, err := fetch(id)\n\tif err != nil {\n\t\treturn "", err\n\t}\n\treturn v, nil\n}\n`, 'go'),
  'fetch.go': 'package store\n\nfunc fetch(id string) (string, error) { return id, nil }\n',
  'go.mod': 'module example.com/store\n\ngo 1.22\n',
};

/** Every TS fetch is awaited inside try/catch. */
const TS_TRY_CORPUS = conventionCorpus((n, N) =>
  `/** Fetches one ${n}. */\ndeclare function fetchJson(url: string): Promise<unknown>;\nexport async function fetch${N}(id: string): Promise<unknown> {\n  try {\n    return await fetchJson('/${n}s/' + id);\n  } catch (err) {\n    console.error(err);\n    return null;\n  }\n}\n`);

/** A Go widget loader whose error branch is `handle`, among propagators. */
const goWidget = (name: string, imports: string, handle: string, extra: Partial<CaseSample> = {}): CaseSample => ({
  name, path: 'widget.go', ownProject: true, files: GO_PROPAGATE_CORPUS,
  code: `package store\n${imports}\n// LoadWidget reads one widget.\nfunc LoadWidget(id string) (string, error) {\n\tv, err := fetch(id)\n\tif err != nil {\n${handle}\n\t}\n\treturn v, nil\n}\n`,
  ...extra,
});

/** A TS widget fetcher with body `body`, among try/catch fetchers. */
const tsWidget = (name: string, body: string, extra: Partial<CaseSample> = {}): CaseSample => ({
  name, path: 'widget.ts', ownProject: true, files: TS_TRY_CORPUS,
  code: `/** Fetches one widget. */\ndeclare function fetchJson(url: string): Promise<unknown>;\ndeclare function load(id: string, cb: (err: unknown, v: unknown) => void): void;\nexport async function fetchWidget(id: string): Promise<unknown> {\n${body}\n}\n`,
  ...extra,
});

/** Error-handling shape cases by rule ID. */
export const ERROR_HANDLING_CASES: CaseSamples = {
  'conventions/error-handling': {
    invalid: [
      goWidget('Go: formatting the error without %w is opaque-wrap, not propagate', '\nimport "fmt"\n',
        '\t\treturn "", fmt.Errorf("load widget: %v", err)', { count: 1, mentions: ['opaque-wrap'] }),
      tsWidget('TS: an if (err) callback among try/catch is the if-err shape',
        "  return new Promise((resolve) => {\n    load(id, (err, v) => {\n      if (err) {\n        resolve(null);\n        return;\n      }\n      resolve(v);\n    });\n  });",
        { count: 1, mentions: ['if-err'] }),
    ],
    valid: [
      goWidget('Go: wrapping with %w propagates', '\nimport "fmt"\n', '\t\treturn "", fmt.Errorf("load widget: %w", err)', { nearMiss: true }),
      goWidget('Go: errors.Wrap from pkg/errors propagates', '\nimport "github.com/pkg/errors"\n', '\t\treturn "", errors.Wrap(err, "load widget")'),
      goWidget('Go: wrapping in one branch and returning unchanged in another are one shape', '\nimport "fmt"\n',
        '\t\tif id == "" {\n\t\t\treturn "", err\n\t\t}\n\t\treturn "", fmt.Errorf("load widget %s: %w", id, err)'),
      tsWidget('TS: a string holding "try {" is not a try/catch, so the body has no shape',
        "  const note = 'try { this is not a real try block';\n  return note;", { nearMiss: true }),
      tsWidget('TS: a body mixing try/catch and .catch() has two shapes and is not judged',
        "  try {\n    await fetchJson('/a/' + id);\n  } catch (err) {\n    console.error(err);\n  }\n  return fetchJson('/widgets/' + id).catch(() => null);"),
    ],
  },
};
