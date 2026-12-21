/**
 * The coverage panel line names the share of the tree its verdicts rest on:
 * files dropped as `extension not known` were never read by any rule, so a
 * "clean" printed without that share reads as a verdict on files the auditor
 * skipped (a Lua addon read "87 clean" with 35 of 37 files unread).
 */

import { describe, it, expect } from 'vitest';
import { formatCoveragePanelLine, unreadShareSegment } from './coveragePanel.js';
import type { AuditResult, FileAccountingSummary } from '../types.js';

function accounting(over: Partial<FileAccountingSummary>): FileAccountingSummary {
  return { touched: 0, analyzed: 0, partiallyAnalyzed: 0, dropped: 0, infraPruned: [], reasons: {}, ...over };
}

function result(fa?: FileAccountingSummary): AuditResult {
  return {
    summary: { heldOut: 0 },
    metadata: {
      coverage: [
        { ruleId: 'a', analyzer: 'a', state: 'clean', count: 0 },
        { ruleId: 'b', analyzer: 'b', state: 'fired', count: 1 },
      ],
      diagnostics: [],
      ...(fa ? { fileAccounting: fa } : {}),
    },
  } as unknown as AuditResult;
}

const UNCHANGED =
  '── Coverage panel ── 1 fired · 1 clean · 0 incomplete · 0 not-applicable · 0 unsupported · ' +
  '0 cannot-fire · 0 unproven sites · 0 held out by profile';

describe('coverage panel — unread share', () => {
  it('names how many files were not analyzed and why when files are dropped as extension not known', () => {
    const fa = accounting({
      touched: 37,
      analyzed: 2,
      dropped: 35,
      reasons: { 'extension not known': { count: 35, files: [] } },
    });
    expect(formatCoveragePanelLine(result(fa))).toBe(
      `${UNCHANGED} · 35 of 37 files not analyzed (extension not known)`,
    );
  });

  it('prints the panel line unchanged when no file was dropped', () => {
    const fa = accounting({ touched: 4, analyzed: 4 });
    expect(formatCoveragePanelLine(result(fa))).toBe(UNCHANGED);
    expect(formatCoveragePanelLine(result())).toBe(UNCHANGED);
  });

  it('other drop reasons do not claim an unknown-extension share', () => {
    const fa = accounting({
      touched: 5,
      analyzed: 4,
      dropped: 1,
      reasons: { 'parse failed': { count: 1, files: [] } },
    });
    expect(unreadShareSegment(fa)).toBe('');
  });

  it('does not count a consumed (partial) unknown-extension file as not analyzed', () => {
    const fa = accounting({
      touched: 10, analyzed: 7, partiallyAnalyzed: 2, dropped: 1,
      reasons: {
        'extension not known': {
          count: 3,
          files: [
            { filePath: '/p/Graph.toc', partial: true },
            { filePath: '/p/Embeds.xml', partial: true },
            { filePath: '/p/Docs/notes.toc' },
          ],
        },
      } as FileAccountingSummary['reasons'],
    });
    expect(unreadShareSegment(fa)).toBe(' · 1 of 10 files not analyzed (extension not known)');
  });

  it('returns null when the run has no coverage', () => {
    expect(formatCoveragePanelLine({ metadata: {} } as unknown as AuditResult)).toBeNull();
  });
});
