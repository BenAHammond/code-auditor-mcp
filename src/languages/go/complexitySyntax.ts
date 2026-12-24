/**
 * Go's cyclomatic complexity table: gocyclo's rule (fzipp/gocyclo
 * complexity.go `Visit`). Each `if`, `for`/`range`, case clause with a list,
 * select comm clause with a communication, and `&&`/`||` adds one. A switch or
 * select statement adds nothing itself, and a `default` clause (tree-sitter's
 * separate `default_case`) is not a decision point. A nested function literal
 * counts toward its enclosing function, as gocyclo's walk of the whole
 * declaration does, so there is no boundary.
 */
import type { ComplexityGrammar } from '../complexity.js';

/** gocyclo decision points over tree-sitter-go. */
export const GO_COMPLEXITY: ComplexityGrammar = {
  decisions: new Set(['if_statement', 'for_statement', 'expression_case', 'type_case', 'communication_case']),
  operators: new Set(['&&', '||']),
};
