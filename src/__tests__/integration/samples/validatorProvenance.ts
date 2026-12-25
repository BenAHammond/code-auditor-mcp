/**
 * cross-domain/no-validator-reachable cases where the validator is found by
 * provenance alone: no `validators` are configured, and its name (`checkOrder`)
 * is not one the validate/assert name fallback picks. It is a validator only
 * because the function index records that its body uses a validator package's
 * import (`joi`), which is what these cases pin.
 */
import type { CaseSample, CaseSamples } from './types.js';

const DB = "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n";

/** A writer of `orders`; it validates first when `checked`. */
const writer = (name: string, checked: boolean): string =>
  `${DB}\n${checked ? "import { checkOrder } from './check';\n\n" : ''}/** ${name}. */\nexport function ${name}(id: string): void {\n${checked ? '  checkOrder(id);\n' : ''}  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, '${name}');\n}\n`;

/** The project around `draftOrder.ts`: four checked writers, a reader, the schema and the joi-using validator. */
const project = (draftChecked: boolean): Pick<CaseSample, 'code' | 'path' | 'files' | 'ownProject' | 'config'> => ({
  code: writer('draftOrder', draftChecked),
  path: 'draftOrder.ts',
  files: {
    'check.ts': "import joi from 'joi';\n\n/** Throws when an order id is malformed. */\nexport function checkOrder(id: string): void {\n  joi.assert(id, joi.string().min(1));\n}\n",
    'schema.sql': 'CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL);\n',
    'read.ts': `${DB}\n/** listOrders. */\nexport function listOrders(id: string): void {\n  db.prepare('SELECT id, status FROM orders WHERE id = ?').all(id);\n}\n`,
    'createOrder.ts': writer('createOrder', true),
    'importOrder.ts': writer('importOrder', true),
    'cloneOrder.ts': writer('cloneOrder', true),
    'restoreOrder.ts': writer('restoreOrder', true),
  },
  ownProject: true,
  config: { 'cross-domain': { validatorBypass: { minCorpus: 3, modeShare: 0.75, depth: 3 } } },
});

/** Provenance-only validator cases: a writer skipping the joi-using validator is reported; none skipping is clean. */
export const VALIDATOR_PROVENANCE_CASES: CaseSamples = {
  'cross-domain/no-validator-reachable': {
    invalid: [
      { name: 'a validator known only by its joi import: the one writer that skips it is reported', ...project(false), count: 1 },
    ],
    valid: [
      { name: 'a validator known only by its joi import: every writer reaches it', ...project(true) },
    ],
  },
};
