/**
 * Universal Security Analyzer
 *
 * Spec 61 R6 — the three single-file syntactic rules the tool should have had
 * but did not, so twelve hand-found security defects passed a self-audit
 * silently:
 *
 *   - `command-injection-risk`        — a shell/process invocation whose command
 *     is built by interpolation or string concatenation.
 *   - `dynamic-require-of-project-path` — `require()` / `createRequire(...)()` /
 *     `import()` of a path discovered from the project tree (a config candidate,
 *     a directory walk, a project-root join), which *executes* the file.
 *   - `unescaped-html-interpolation`  — a data value interpolated into an HTML
 *     template without an escaping call (stored XSS).
 *
 * The three share the same shape as the other universal security analyzers: a
 * single `analyzeAST` that walks the tree and emits violations. Test/fixture
 * files are not special-cased here: `excludePaths` decides them at discovery.
 */

import { UniversalAnalyzer } from '../../languages/UniversalAnalyzer.js';
import { withRuleTiming } from '../ruleTiming.js';
import { walkAST, getNodeText, getFieldNode } from '../../languages/adapterBridge.js';
import type { Violation } from '../../types.js';
import type { AST, LanguageAdapter, ASTNode } from '../../languages/types.js';
import { htmlSinkFlow, htmlSubstitutions } from '../../languages/typescript/securityCandidates.js';
import { indexParameters, isEscapeCall, isNonMarkupMember, isUnescapedParameter, type ParameterIndex } from '../../languages/typescript/htmlParameters.js';

/** Configuration for the Security analyzer. */
export interface SecurityAnalyzerConfig {
  checkCommandInjection?: boolean;
  checkDynamicRequire?: boolean;
  checkUnescapedHtml?: boolean;
}

/** The security analyzer's defaults, used for every option a config leaves unset. */
export const DEFAULT_SECURITY_CONFIG: SecurityAnalyzerConfig = {
  checkCommandInjection: true,
  checkDynamicRequire: true,
  checkUnescapedHtml: true,
};

/**
 * Child-process entry points whose *first argument* is the command string. When
 * that string is interpolated or concatenated, a value the operator did not
 * intend can become a shell command. `execAsync` is `util.promisify(exec)` — the
 * same sink under a different name (RuntimeManager's pre-fix `execAsync(\`cd
 * "${goDir}" && …\`)` is the proof site).
 */
const SHELL_PROCESS_FUNCTIONS = new Set([
  'execSync', 'exec', 'execFile', 'execFileSync',
  'spawn', 'spawnSync', 'fork', 'execAsync',
]);

/** Escaping-call names that neutralize an HTML interpolation. */
const ESCAPE_FNS = new Set([
  'escapeHtml', 'htmlEscape', 'escape', 'escapeHTML',
  'sanitize', 'sanitizeHtml', 'h', 'e',
]);

/** A string-valued constant: a `string` node or a substitution-free template. */
function isStringConstant(node: ASTNode | undefined): boolean {
  if (!node) return false;
  if (node.type === 'string') return true;
  if (node.type === 'template_string') {
    const hasSub = (node.children ?? []).some((c) => c.type === 'template_substitution');
    return !hasSub;
  }
  return false;
}

/** A substitution's expression is a compile-time literal, not a computed value. */
function isLiteralNode(node: ASTNode | undefined): boolean {
  if (!node) return false;
  if (['string', 'number', 'true', 'false', 'null', 'undefined'].includes(node.type)) return true;
  if (node.type === 'template_string') {
    const hasSub = (node.children ?? []).some((c) => c.type === 'template_substitution');
    if (!hasSub) return true; // substitution-free template is a constant
  }
  return false;
}

/**
 * The first argument (child of the `arguments` node) of a call, if any.
 */
function firstArgument(node: ASTNode): ASTNode | undefined {
  const args = node.children?.find((c) => c.type === 'arguments');
  return args?.children?.[0];
}

/** `node` is a bare `require(x)` call — callee is the identifier `require`. */
function isBareRequire(node: ASTNode, sourceCode: string): boolean {
  const fn = node.children?.[0];
  return fn?.type === 'identifier' && getNodeText(fn, sourceCode) === 'require';
}

/** `node` is a `createRequire(...)(x)` call — callee is itself a createRequire call. */
function isCreateRequireInvocation(node: ASTNode, sourceCode: string): boolean {
  const fn = node.children?.[0];
  if (fn?.type !== 'call_expression') return false;
  const innerFn = fn.children?.[0];
  return innerFn?.type === 'identifier' && getNodeText(innerFn, sourceCode) === 'createRequire';
}

/** The operator text of a `binary_expression`, if it is the given token. */
function binaryOperatorIs(node: ASTNode, token: string, sourceCode: string): boolean {
  const op = getFieldNode(node, 'operator');
  if (op) return getNodeText(op, sourceCode).trim() === token;
  return (node.children ?? []).some((c) => getNodeText(c, sourceCode) === token);
}

/**
 * The property name of a `member_expression` (`sessionData.path` → `path`),
 * or null when there is no property identifier.
 */
function memberPropertyName(node: ASTNode, sourceCode: string): string | null {
  const prop = node.children?.find((c) => c.type === 'property_identifier');
  return prop ? getNodeText(prop, sourceCode) : null;
}

/**
 * Security analyzer: three Spec-61 rules that should have caught the twelve
 * hand-found defects.
 */
export class UniversalSecurityAnalyzer extends UniversalAnalyzer {
  readonly name = 'security';
  readonly description = 'Detects command injection, dynamic require of project paths, and unescaped HTML interpolation';
  readonly category = 'security';

  /**
   * Per-file presence of each rule's *trigger construct*, reset on every
   * `analyzeAST` call. Coverage uses this to distinguish `clean` ("the construct
   * the rule inspects is present, and nothing was wrong") from `notApplicable`
   * ("no such construct anywhere in the corpus — nothing to check"). Without it,
   * a repo with no shell invocation reads `clean` on `command-injection-risk`,
   * the tool's strongest claim, when the truth is the input was never there.
   */
  private lastSawInput = { shellProcess: false, dynamicRequire: false, htmlSink: false };

  /** Which trigger constructs the most recent `analyzeAST` call encountered. */
  get inputPresence(): { shellProcess: boolean; dynamicRequire: boolean; htmlSink: boolean } {
    return { ...this.lastSawInput };
  }

  protected async analyzeAST(
    ast: AST,
    adapter: LanguageAdapter,
    config: SecurityAnalyzerConfig,
    sourceCode: string,
  ): Promise<Violation[]> {
    const violations: Violation[] = [];
    const finalConfig = { ...DEFAULT_SECURITY_CONFIG, ...config };
    this.lastSawInput = { shellProcess: false, dynamicRequire: false, htmlSink: false };

    if (finalConfig.checkCommandInjection !== false) {
      withRuleTiming('command-injection-risk', () => {
        walkAST(ast.root, (node) => {
          if (node.type === 'call_expression') {
            violations.push(...this.checkCommandInjection(node, adapter, sourceCode, ast.filePath));
          }
        });
      });
    }

    if (finalConfig.checkDynamicRequire !== false) {
      withRuleTiming('dynamic-require-of-project-path', () => {
        walkAST(ast.root, (node) => {
          if (node.type === 'call_expression') {
            violations.push(...this.checkDynamicRequire(node, adapter, sourceCode, ast.filePath));
          }
        });
      });
    }

    if (finalConfig.checkUnescapedHtml !== false) {
      withRuleTiming('unescaped-html-interpolation', () => {
        const { templates: sinkTemplates, sawSink, decodedReads } = htmlSinkFlow(ast, sourceCode);
        // An HTML sink exists in the corpus: the rule's input is present whether
        // or not any interpolation reaches it unescaped.
        if (sawSink) this.lastSawInput.htmlSink = true;
        const params = sinkTemplates.size > 0 ? indexParameters(ast.root, sourceCode) : undefined;
        walkAST(ast.root, (node) => {
          if (node.type === 'template_string' && sinkTemplates.has(node) && params) {
            violations.push(...this.checkUnescapedHtml(node, adapter, sourceCode, ast.filePath, params));
          }
        });
        for (const read of decodedReads) violations.push(this.decodedTextViolation(read, sourceCode, ast.filePath));
      });
    }

    return violations;
  }

  /** A node's decoded text (`nodeValue`/`textContent`/`innerText`) reaching an HTML sink. */
  private decodedTextViolation(read: ASTNode, sourceCode: string, filePath: string): Violation {
    const prop = memberPropertyName(read, sourceCode) ?? 'textContent';
    return this.createViolation(
      filePath,
      read.location.start,
      `Unescaped HTML interpolation: ${prop} is a node's decoded text, written into an HTML sink. ` +
        'Reading the text decodes entities (&lt; becomes <), so any escaping done before is undone and the text is parsed as markup. ' +
        'Escape the decoded text again before the sink, or build the result with DOM nodes (textContent, createElement).',
      {
        severity: 'severe',
        rule: 'unescaped-html-interpolation',
        symbol: prop,
        resolution: {
          action: 'escape-html-interpolation',
          summary: `Escape the decoded ${prop} again (escapeHtml(node.${prop})) before it reaches the HTML sink.`,
          symbols: [prop],
          files: [filePath],
          lines: [read.location.start.line],
        },
      },
    );
  }

  // ── command-injection-risk ────────────────────────────────────────────────

  private checkCommandInjection(
    node: ASTNode,
    adapter: LanguageAdapter,
    sourceCode: string,
    filePath: string,
  ): Violation[] {
    const fn = node.children?.[0];
    // Only a bare identifier (`execSync(...)`), never a member access
    // (`this.db.exec(...)` is SQLite, not a shell).
    if (fn?.type !== 'identifier') return [];
    const fnName = getNodeText(fn, sourceCode);
    if (!SHELL_PROCESS_FUNCTIONS.has(fnName)) return [];

    // The rule's input is present — a shell/process invocation exists in the
    // corpus, whether or not this particular one is interpolated. Record it so
    // coverage can report `clean` rather than `notApplicable`.
    this.lastSawInput.shellProcess = true;

    const cmd = firstArgument(node);
    if (!cmd) return [];

    let unsafe = false;
    if (cmd.type === 'template_string') {
      unsafe = (cmd.children ?? []).some((c) => c.type === 'template_substitution');
    } else if (cmd.type === 'binary_expression') {
      if (binaryOperatorIs(cmd, '+', sourceCode)) {
        const left = getFieldNode(cmd, 'left');
        const right = getFieldNode(cmd, 'right');
        unsafe = !isLiteralNode(left) || !isLiteralNode(right);
      }
    }

    if (!unsafe) return [];

    return [this.createViolation(
      filePath,
      node.location.start,
      `Unsafe process invocation: ${fnName}() is passed a command built by interpolation/concatenation, so a value can become a shell command. Pass the command as a string literal and arguments as an argv array (execFileSync/spawn), never a shell string.`,
      {
        severity: 'critical',
        rule: 'command-injection-risk',
        symbol: fnName,
        resolution: {
          action: 'use-argv-array',
          summary: `Replace ${fnName} with an argv-array form (execFileSync/spawn) whose command is a string literal and whose arguments are separate array elements, so no shell interprets them.`,
          symbols: [fnName],
          files: [filePath],
          lines: [node.location.start.line],
        },
      },
    )];
  }

  // ── dynamic-require-of-project-path ────────────────────────────────────────

  private checkDynamicRequire(
    node: ASTNode,
    adapter: LanguageAdapter,
    sourceCode: string,
    filePath: string,
  ): Violation[] {
    const fn = node.children?.[0];
    let isForm = false;
    if (isBareRequire(node, sourceCode) || fn?.type === 'import') {
      isForm = true; // require(x) or import(x)
    } else if (isCreateRequireInvocation(node, sourceCode)) {
      isForm = true; // createRequire(...)(x)
    }
    if (!isForm) return [];

    // A require()/import()/createRequire(...)() invocation exists — the rule's
    // input is present regardless of whether the specifier is computed.
    this.lastSawInput.dynamicRequire = true;

    const arg = firstArgument(node);
    if (!arg) return [];

    // Computed: not a string literal, and not a substitution-free template.
    if (isLiteralNode(arg)) return [];

    const text = getNodeText(arg, sourceCode).toLowerCase();
    // Project-config-path-derived: a config-named path (the config candidate /
    // project-root join / directory-walk result this rule exists to catch).
    const isConfigPath = /config/.test(text) && /path|file|dir|join\(|resolve\(|pathtofileurl|href/.test(text);
    if (!isConfigPath) return [];

    return [this.createViolation(
      filePath,
      node.location.start,
      `Dynamic require/import of a project config path: ${getNodeText(arg, sourceCode)}. A path discovered from the project tree is executed when it is require()'d or import()'d. Read config files without executing them (static extraction).`,
      {
        severity: 'critical',
        rule: 'dynamic-require-of-project-path',
        resolution: {
          action: 'static-config-extraction',
          summary: 'Replace the dynamic require/import with static extraction (read the source and extract the literal export) so a project-supplied config is never executed.',
          symbols: [getNodeText(fn!, sourceCode)],
          files: [filePath],
          lines: [node.location.start.line],
        },
      },
    )];
  }

  // ── unescaped-html-interpolation ───────────────────────────────────────────

  private checkUnescapedHtml(
    node: ASTNode,
    adapter: LanguageAdapter,
    sourceCode: string,
    filePath: string,
    params: ParameterIndex,
  ): Violation[] {
    // Reached only for templates whose value flows to an HTML sink (see
    // htmlSinkFlow), so no markup check is needed here.
    const violations: Violation[] = [];
    for (const sub of htmlSubstitutions(node, sourceCode)) {
      const v = this.checkInterpolation(sub, adapter, sourceCode, filePath, node, params);
      if (v) violations.push(v);
    }
    return violations;
  }

  private checkInterpolation(
    sub: ASTNode,
    adapter: LanguageAdapter,
    sourceCode: string,
    filePath: string,
    template: ASTNode,
    params: ParameterIndex,
  ): Violation | null {
    const expr = sub.children?.[0];
    if (!expr) return null;
    // Escape-wrapped (`${escapeHtml(x)}`) is the fix, not the finding.
    if (isEscapeCall(expr, sourceCode, ESCAPE_FNS)) return null;
    // Resolve the interpolated value. `x || 'default'` / `x ?? d` interpolate the
    // *value* operand `x` — the default is a fallback, not a second sink, so the
    // rule looks at `x` (the left operand) and ignores the default.
    let value: ASTNode = expr;
    while (value.type === 'binary_expression') {
      const opNode = getFieldNode(value, 'operator');
      const op = opNode ? getNodeText(opNode, sourceCode).trim() : null;
      if (op !== '||' && op !== '??') return null; // arithmetic/`+` is not a plain value sink
      const left = getFieldNode(value, 'left');
      const right = getFieldNode(value, 'right');
      if (!left || !right) return null;
      // A string fallback (`x || '…'`) marks a string-valued interpolation — the
      // dangerous case. A numeric fallback (`x || 0`) marks a count and is safe,
      // so `${totalSections || 0}` stays silent.
      if (!isStringConstant(right)) return null;
      value = left;
    }
    // Only a data member access (`violation.file`, `codeMap.quickPreview`) is a
    // string sink; bare identifiers (loop vars, pre-built HTML fragments), calls
    // (`.map()`, `JSON.stringify`, `new Date().toX()`), ternaries, and literals
    // are not. See the authenticity ledger for the gap this leaves.
    // A plain parameter is a string sink too, unless every same-file caller
    // passes an escaped value (see languages/typescript/htmlParameters.ts).
    const prop = value.type === 'identifier' && isUnescapedParameter(template, getNodeText(value, sourceCode), params, sourceCode, ESCAPE_FNS)
      ? getNodeText(value, sourceCode)
      : value.type === 'member_expression' && !isNonMarkupMember(value, params, sourceCode) ? memberPropertyName(value, sourceCode) : null;
    if (!prop) return null;

    return this.createViolation(
      filePath,
      sub.location.start,
      `Unescaped HTML interpolation: ${prop} is inserted into an HTML template without an escaping call. Analysis-controlled strings (file paths, messages, previews) can carry markup — wrap the interpolation in escapeHtml() to prevent stored XSS.`,
      {
        severity: 'severe',
        rule: 'unescaped-html-interpolation',
        symbol: prop,
        resolution: {
          action: 'escape-html-interpolation',
          summary: `Wrap the ${prop} interpolation in an escaping call (e.g. \${escapeHtml(${prop})}) before it reaches the HTML template.`,
          symbols: [prop],
          files: [filePath],
          lines: [sub.location.start.line],
        },
      },
    );
  }
}
