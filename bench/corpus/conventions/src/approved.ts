// approved.ts — near-miss file that follows all conventions: zero violations expected.
//
//   usage-pair     — flushes the report handleError() returns
//   import-form    — default lodash import matches convention
//   error-handling — try/catch matches convention
//   export-shape   — named export matches convention
//   naming         — PascalCase export matches convention

import lodash from 'lodash';

// Follows usage-pair convention: flushes handleError's report
function approvedHandler() {
  const report = handleError();
  report.flush();
}

// Follows error-handling and usage-pair conventions: try/catch, calls both
function approvedWithCatch() {
  try {
    doSomething();
  } catch (e) {
    const report = handleError(e);
    report.flush();
  }
}

// Follows export-shape and naming conventions: named export, PascalCase
export function ApprovedExport() {
  return 'approved';
}
