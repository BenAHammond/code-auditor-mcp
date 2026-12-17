// helpers.ts — project-defined error helper used as the usage-pair
// antecedent; the report it returns is flushed by the consequent (`report.flush`). Deliberately NOT exported: naming and export-shape
// conventions only consider exported functions, so these camelCase helpers stay
// out of the naming/export-shape population while remaining resolvable in the
// function index (Spec 22 R5.2 requires the antecedent to be project-defined).
function handleError(err?: unknown): { flush(): void } {
  const lines = [String(err)];
  return { flush: () => console.error(lines.join('\n')) };
}
