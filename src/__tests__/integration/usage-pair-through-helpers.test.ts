/**
 * conventions/usage-pair credits a function with a companion call made in a
 * same-directory helper it calls (a caller that hands `Commit` to
 * `finish(tx)` has made the `Begin`/`Commit` pair), but never with a call made
 * only inside the antecedent itself, at any depth: reaching `Begin` again
 * through a helper does not make `Begin`'s own calls the caller's.
 *
 * Integration suite: the real runAudit over an in-memory Go project.
 */
import { describe, it, expect } from 'vitest';
import { auditFiles } from '../../../test/hermetic/audit.js';
import { conventionCorpus } from '../../analyzers/ruleRegistry.js';

/** Every Save function begins a transaction, writes, and commits it. */
const CORPUS = conventionCorpus((n, N) =>
  `package store\n\n// Save${N}s saves ${n}s.\nfunc Save${N}s() error {\n\ttx, _ := Begin()\n\ttx.Write("${n}s")\n\treturn tx.Commit()\n}\n`, 'go');

/** The transaction type. `Begin` itself calls `tx.Commit` on a probe transaction, under the same name its callers use. */
const TX = 'package store\n\n// Tx is a transaction.\ntype Tx struct{}\n\n// Write writes a table.\nfunc (t *Tx) Write(table string) {}\n\n'
  + '// Commit commits it.\nfunc (t *Tx) Commit() error { return nil }\n\n'
  + '// Begin begins one, after checking the store accepts commits.\nfunc Begin() (*Tx, error) {\n\ttx := &Tx{}\n\t_ = tx.Commit()\n\treturn &Tx{}, nil\n}\n';

/** Audit the corpus plus `widget.go`; return the functions usage-pair reports. */
async function reported(widget: string): Promise<string[]> {
  const { findings } = await auditFiles({ 'go.mod': 'module store\n\ngo 1.22\n', 'tx.go': TX, ...CORPUS, 'widget.go': widget });
  return findings('conventions/usage-pair').filter((f) => f.file.endsWith('widget.go')).map((f) => f.message.includes('Commit') ? String(f.line) : '?');
}

describe('conventions/usage-pair through same-directory helpers', () => {
  it('a commit made only inside Begin, reached again through a helper, is not the caller\'s', async () => {
    const widget = 'package store\n\n// SaveWidgets saves widgets.\nfunc SaveWidgets() error {\n\ttx, _ := Begin()\n\ttx.Write("widgets")\n\twarm()\n\treturn nil\n}\n\n'
      + '// warm opens and drops a transaction.\nfunc warm() {\n\t_, _ = Begin()\n}\n';
    // SaveWidgets is on line 4 and warm on line 12: neither ever commits its own transaction.
    expect((await reported(widget)).sort()).toEqual(['12', '4']);
  });

  it('a commit made in a helper that is not the antecedent is the caller\'s', async () => {
    const widget = 'package store\n\n// SaveWidgets saves widgets.\nfunc SaveWidgets() error {\n\ttx, _ := Begin()\n\ttx.Write("widgets")\n\treturn finish(tx)\n}\n\n'
      + '// finish commits a transaction.\nfunc finish(tx *Tx) error {\n\treturn tx.Commit()\n}\n';
    expect(await reported(widget)).toEqual([]);
  });
});
