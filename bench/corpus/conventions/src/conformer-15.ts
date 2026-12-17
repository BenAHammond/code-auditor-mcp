// Conforming module: default lodash import (import-form), PascalCase named
// export (naming + export-shape), try/catch (error-handling), and the
// handleError -> report.flush pair (usage-pair). The lodash import is deliberately
// unused in the body — a shared lodash call would co-occur with the error
// helpers 20× and mint a spurious usage-pair consequent.
import lodash from 'lodash';

export function Conformer15(input: string): string {
  try {
    return `processed: ${input}`;
  } catch (err) {
    const report = handleError(err);
    report.flush();
  }
}
