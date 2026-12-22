/**
 * Spec 68 §3.2 — the per-file `security-candidates` producer.
 *
 * Projects the three single-file security constructs (Spec 61 R6) onto the
 * serializable `SecurityCandidate` fact. It re-homes the *structural* half of
 * `UniversalSecurityAnalyzer` — the AST walk that decides whether a shell call's
 * command is interpolated/concatenated, whether a require/import specifier is
 * computed, and whether a template substitution reaches an HTML sink unescaped —
 * while leaving the *pure-text* classification (`isConfigPath`, the
 * test/fixture skip) and the finding construction (message/resolution/severity)
 * to the rule.
 *
 * The producer never decides "is this a finding": it projects the positional
 * context and the resolved name/prop, exactly as `secretCandidates.ts` does for
 * `secret-candidates`. For `unescaped-html` the producer re-homes the full
 * three-phase sink-flow analysis (`collectLocalFlow` → `collectSinkRoots` →
 * `propagateSinkFlow`) and the per-substitution resolution of the interpolated
 * member access; the rule's only job is to skip test/fixture files and assemble
 * the message/resolution.
 */

import type { ReaderFile } from '../readerFile.js';
import type { SecurityCandidate } from '../../facts/security.js';
import { walkAST, getNodeText, getFieldNode } from '../adapterBridge.js';
import type { AST, ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { isGoValueFree, goValueFreePackageNames, type GoSyntaxNode } from '../go/goSqlSafety.js';
import { listedArguments } from '../callArguments.js';
import { getLanguageFromPath } from '../../utils/fileDiscovery.js';
import { argumentSafety, indexParameters, isEscapeCall, isNonMarkupMember, isUnescapedParameter, markupParameterIndex, type ParameterIndex } from './htmlParameters.js';

/** Child-process entry points whose first argument is the command string. */
const SHELL_PROCESS_FUNCTIONS = new Set([
  'execSync', 'exec', 'execFile', 'execFileSync',
  'spawn', 'spawnSync', 'fork', 'execAsync',
]);

/** Escaping-call names that neutralize an HTML interpolation. */
const ESCAPE_FNS = new Set([
  'escapeHtml', 'htmlEscape', 'escape', 'escapeHTML',
  'sanitize', 'sanitizeHtml', 'h', 'e',
]);

/** Method names whose result still carries the receiver's value (taint flows). */
const RECEIVER_PASSTHROUGH_METHODS = new Set([
  'join', 'concat', 'toString', 'valueOf', 'slice', 'substring', 'substr',
  'trim', 'trimStart', 'trimEnd', 'replace', 'replaceAll',
  'toLowerCase', 'toUpperCase', 'padStart', 'padEnd', 'at', 'charAt',
  'filter', 'sort', 'flat', 'reverse',
]);

/** Array methods whose result is built from the callback's returned value. */
const MAP_VALUE_METHODS = new Set(['map', 'flatMap']);

/** Object names treated as an HTTP response whose `.send`/`.write` emits HTML. */
const HTTP_RESPONSE_OBJECTS = new Set(['res', 'response', 'resp', 'reply']);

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
    if (!hasSub) return true;
  }
  return false;
}

/** The first argument (child of the `arguments` node) of a call, if any. */
function firstArgument(node: ASTNode): ASTNode | undefined {
  return nthArgument(node, 0);
}

/** The call's argument at `index` (0-based), or undefined. */
function nthArgument(node: ASTNode, index: number): ASTNode | undefined {
  return listedArguments(node.children?.find((c) => c.type === 'arguments'))[index];
}

/** String methods whose second argument (the replacement) is copied into the
 *  result: `s.replace(pattern, replacement)`. The pattern is not. */
const REPLACEMENT_ARGUMENT_METHODS = new Set(['replace', 'replaceAll']);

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

/** The property name of a `member_expression` (`sessionData.path` → `path`). */
function memberPropertyName(node: ASTNode, sourceCode: string): string | null {
  const prop = node.children?.find((c) => c.type === 'property_identifier');
  return prop ? getNodeText(prop, sourceCode) : null;
}

/** Collect the expressions a function body can return (for taint-through-return). */
function collectReturnExpressions(bodyNode: ASTNode): ASTNode[] {
  const out: ASTNode[] = [];
  walkAST(bodyNode, (n) => {
    if (n.type === 'return_statement') {
      const expr = (n.children ?? []).find((c) => c.type !== ';');
      if (expr) out.push(expr);
    }
  });
  return out;
}

/**
 * The sink arguments of an HTML-emitting call (`res.send`/`document.write`/
 * `insertAdjacentHTML`/`setHTMLUnsafe`/`.html(x)`), or [] for any other call.
 */
function htmlSinkArguments(callNode: ASTNode, sourceCode: string): ASTNode[] {
  const fn = callNode.children?.[0];
  if (fn?.type !== 'member_expression') return [];
  const prop = memberPropertyName(fn, sourceCode);
  const obj = fn.children?.find((c) => c.type === 'identifier');
  const objName = obj ? getNodeText(obj, sourceCode) : null;

  if (prop === 'insertAdjacentHTML') {
    const html = listedArguments(callNode.children?.find((c) => c.type === 'arguments'))[1];
    return html ? [html] : [];
  }
  if (prop === 'send' || prop === 'write') {
    if (!objName || (!HTTP_RESPONSE_OBJECTS.has(objName) && objName !== 'document')) return [];
    const first = firstArgument(callNode);
    return first ? [first] : [];
  }
  if (prop === 'setHTMLUnsafe') {
    const first = firstArgument(callNode);
    return first ? [first] : [];
  }
  if (prop === 'html') {
    const args = callNode.children?.find((c) => c.type === 'arguments');
    const first = args?.children?.[0];
    return first ? [first] : [];
  }
  return [];
}

/** The expressions a function body can return, used for taint-through-return. */
function returnsOf(fnNode: ASTNode): ASTNode[] {
  if (fnNode.type === 'arrow_function') {
    const block = fnNode.children?.find((c) => c.type === 'statement_block');
    if (!block) {
      const children = fnNode.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) {
        const c = children[i];
        if (c.type === 'formal_parameters' || c.type === '=>') continue;
        return [c];
      }
      return [];
    }
    return collectReturnExpressions(block);
  }
  const block = fnNode.children?.find((c) => c.type === 'statement_block');
  return block ? collectReturnExpressions(block) : [];
}

/** Phase 1 — local value flow: bindings + per-function-name return expressions. */
function collectLocalFlow(
  ast: AST,
  sourceCode: string,
): { bindings: Map<string, ASTNode[]>; returnsByName: Map<string, ASTNode[]> } {
  const bindings = new Map<string, ASTNode[]>();
  const returnsByName = new Map<string, ASTNode[]>();

  walkAST(ast.root, (node) => {
    if (node.type === 'variable_declarator') {
      const name = getFieldNode(node, 'name');
      const value = getFieldNode(node, 'value');
      if (name && value) {
        const n = getNodeText(name, sourceCode);
        const arr = bindings.get(n) ?? [];
        arr.push(value);
        bindings.set(n, arr);
        if (value.type === 'arrow_function' || value.type === 'function_expression') {
          const rets = returnsOf(value);
          if (rets.length) returnsByName.set(n, rets);
        }
      }
    } else if (node.type === 'function_declaration') {
      const name = getFieldNode(node, 'name');
      if (name) {
        const rets = returnsOf(node);
        if (rets.length) returnsByName.set(getNodeText(name, sourceCode), rets);
      }
    }
  });

  return { bindings, returnsByName };
}

/** Phase 2 — sink roots: every expression injected into an HTML sink. */
function collectSinkRoots(ast: AST, sourceCode: string): ASTNode[] {
  const sinkRoots: ASTNode[] = [];

  walkAST(ast.root, (node) => {
    if (node.type === 'call_expression') {
      for (const a of htmlSinkArguments(node, sourceCode)) sinkRoots.push(a);
    } else if (node.type === 'assignment_expression') {
      const left = getFieldNode(node, 'left');
      const right = getFieldNode(node, 'right');
      if (left?.type === 'member_expression' && right) {
        const prop = memberPropertyName(left, sourceCode);
        if (prop === 'innerHTML' || prop === 'outerHTML') sinkRoots.push(right);
      }
    } else if (node.type === 'pair') {
      const key = getFieldNode(node, 'key');
      const value = getFieldNode(node, 'value');
      if (key && value) {
        const keyText = getNodeText(key, sourceCode);
        const isHtmlKey = key.type === 'property_identifier'
          ? keyText === '__html'
          : keyText === '"__html"' || keyText === "'__html'";
        if (isHtmlKey) sinkRoots.push(value);
      }
    } else if (node.type === 'jsx_attribute') {
      const nameNode = node.children?.find(
        (c) => c.type === 'property_identifier' || c.type === 'identifier',
      );
      if (nameNode && getNodeText(nameNode, sourceCode) === 'dangerouslySetInnerHTML') {
        const valueNode = node.children?.find(
          (c) => c.type === 'jsx_expression' || c.type === 'string',
        );
        if (valueNode) {
          if (valueNode.type === 'jsx_expression') {
            const inner = valueNode.children?.find((c) => c.type !== '{' && c.type !== '}');
            if (inner) sinkRoots.push(inner);
          } else {
            sinkRoots.push(valueNode);
          }
        }
      }
    } else if (node.type === 'template_string') {
      const isVHtml = (node.children ?? []).some(
        (c) => c.type === 'string_fragment' && /v-html\s*=/i.test(getNodeText(c, sourceCode)),
      );
      if (isVHtml) sinkRoots.push(node);
    }
  });

  return sinkRoots;
}

/** Properties that read a DOM node's text with its entities decoded. (`data`
 *  also does on a Text node, but the name is too common to read as one.) */
const DECODED_TEXT_PROPS = new Set(['nodeValue', 'textContent', 'innerText']);

/** Phase 3 — backward propagation from sink roots to the templates that reach them. */
function propagateSinkFlow(
  sinkRoots: ASTNode[],
  bindings: Map<string, ASTNode[]>,
  returnsByName: Map<string, ASTNode[]>,
  sourceCode: string,
  external?: ASTNode[],
  decoded?: ASTNode[],
): Set<ASTNode> {
  const producers = (e: ASTNode): ASTNode[] => {
    switch (e.type) {
      case 'identifier':
        return bindings.get(getNodeText(e, sourceCode)) ?? [];
      case 'template_string':
        return (e.children ?? [])
          .filter((c) => c.type === 'template_substitution')
          .map((s) => s.children?.[0])
          .filter((x): x is ASTNode => !!x);
      case 'parenthesized_expression': {
        const inner = e.children?.[0];
        return inner ? [inner] : [];
      }
      case 'binary_expression': {
        const left = getFieldNode(e, 'left');
        const right = getFieldNode(e, 'right');
        return [left, right].filter((x): x is ASTNode => !!x);
      }
      case 'ternary_expression': {
        const cons = getFieldNode(e, 'consequence');
        const alt = getFieldNode(e, 'alternative');
        return [cons, alt].filter((x): x is ASTNode => !!x);
      }
      case 'call_expression': {
        const fn = e.children?.[0];
        if (fn?.type === 'identifier') {
          const rets = returnsByName.get(getNodeText(fn, sourceCode));
          // A callee this file does not define (an import): the flow continues in
          // its module, which the rule joins to (see `html-sink-call`).
          if (!rets && !isEscapeCall(e, sourceCode, ESCAPE_FNS)) external?.push(e);
          return rets ?? [];
        }
        if (fn?.type === 'member_expression') {
          const prop = memberPropertyName(fn, sourceCode);
          if (prop && MAP_VALUE_METHODS.has(prop)) {
            const cb = firstArgument(e);
            if (cb && (cb.type === 'arrow_function' || cb.type === 'function_expression')) {
              return returnsOf(cb);
            }
            return [];
          }
          if (prop && RECEIVER_PASSTHROUGH_METHODS.has(prop)) {
            const obj = fn.children?.find(
              (c) => c.type !== 'property_identifier' && c.type !== '.' && c.type !== '?.',
            );
            const out = obj ? [obj] : [];
            // The replacement text lands in the result too: a template passed as
            // `s.replace(re, `<mark>${w}</mark>`)` reaches whatever sink `s` does.
            const replacement = REPLACEMENT_ARGUMENT_METHODS.has(prop) ? nthArgument(e, 1) : undefined;
            if (replacement) out.push(replacement);
            return out;
          }
        }
        return [];
      }
      default:
        return [];
    }
  };

  const sinkTemplates = new Set<ASTNode>();
  const seen = new Set<ASTNode>();
  const queue: ASTNode[] = [...sinkRoots];
  for (let e = queue.shift(); e; e = queue.shift()) {
    if (seen.has(e)) continue;
    seen.add(e);
    if (e.type === 'template_string') sinkTemplates.add(e);
    // A node's decoded text reaching the sink: entities it held come back as
    // markup, whatever escaped them before it was inserted.
    if (e.type === 'member_expression' && DECODED_TEXT_PROPS.has(memberPropertyName(e, sourceCode) ?? '')) decoded?.push(e);
    for (const p of producers(e)) {
      if (!seen.has(p)) queue.push(p);
    }
  }
  return sinkTemplates;
}

/**
 * The templates whose value reaches an HTML sink in one file.
 * @param ast - The file's parsed AST.
 * @param sourceCode - The file's source text.
 * @returns The sink-reaching templates, and whether the file has any HTML sink
 *   (the rule's input is present even when nothing unescaped reaches it).
 */
export function htmlSinkFlow(ast: AST, sourceCode: string): { templates: Set<ASTNode>; sawSink: boolean; externalCalls: ASTNode[]; decodedReads: ASTNode[] } {
  const { bindings, returnsByName } = collectLocalFlow(ast, sourceCode);
  const sinkRoots = collectSinkRoots(ast, sourceCode);
  const externalCalls: ASTNode[] = [];
  const decodedReads: ASTNode[] = [];
  const templates = propagateSinkFlow(sinkRoots, bindings, returnsByName, sourceCode, externalCalls, decodedReads);
  return { templates, sawSink: sinkRoots.length > 0, externalCalls, decodedReads };
}

const FUNCTION_NODES = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function_declaration']);

/** The innermost function under (or equal to) `fn` whose range contains `node`; `undefined` when `node` lies outside `fn`. */
function innermostFunction(fn: ASTNode, node: ASTNode): ASTNode | undefined {
  if (node.range[0] < fn.range[0] || fn.range[1] < node.range[1]) return undefined;
  let best = fn;
  walkAST(fn, (n) => {
    if (n !== fn && FUNCTION_NODES.has(n.type) && n.range[0] <= node.range[0] && node.range[1] <= n.range[1] && n.range[0] >= best.range[0]) best = n;
  });
  return best;
}

/** Exported functions by declared name: `export function f`, `export default function f`, `export const f = (…) => …`. */
function exportedFunctions(ast: AST, sourceCode: string): { name: string; fn: ASTNode }[] {
  const out: { name: string; fn: ASTNode }[] = [];
  walkAST(ast.root, (node) => {
    if (node.type !== 'export_statement') return;
    for (const c of node.children ?? []) {
      if (c.type === 'function_declaration' || c.type === 'generator_function_declaration') {
        const name = getFieldNode(c, 'name');
        if (name) out.push({ name: getNodeText(name, sourceCode), fn: c });
      } else if (c.type === 'lexical_declaration' || c.type === 'variable_declaration') {
        for (const d of c.children ?? []) {
          if (d.type !== 'variable_declarator') continue;
          const name = getFieldNode(d, 'name');
          const value = getFieldNode(d, 'value');
          if (name?.type === 'identifier' && (value?.type === 'arrow_function' || value?.type === 'function_expression')) {
            out.push({ name: getNodeText(name, sourceCode), fn: value });
          }
        }
      }
    }
  });
  return out;
}

/**
 * The `html-export-template` candidates of one file: each HTML substitution in
 * a template an exported function returns (through the same local flow a sink
 * uses), classified as a member access (unescaped whatever the caller passes)
 * or the function's own parameter (the caller's argument decides).
 */
function exportTemplateCandidates(ast: AST, sourceCode: string, filePath: string): SecurityCandidate[] {
  const exported = exportedFunctions(ast, sourceCode);
  if (exported.length === 0) return [];
  const { bindings, returnsByName } = collectLocalFlow(ast, sourceCode);
  const out: SecurityCandidate[] = [];
  let params: ParameterIndex | undefined;
  for (const { name, fn } of exported) {
    const templates = propagateSinkFlow(returnsOf(fn), bindings, returnsByName, sourceCode);
    for (const template of templates) {
      for (const sub of htmlSubstitutions(template, sourceCode)) {
        const value = substitutedValue(sub, sourceCode);
        if (!value) continue;
        const at = { file: filePath, line: sub.location.start.line, column: sub.location.start.column };
        if (value.type === 'member_expression') {
          const prop = memberPropertyName(value, sourceCode);
          if (prop && !isNonMarkupMember(value, (params ??= indexParameters(ast.root, sourceCode)), sourceCode)) out.push({ kind: 'html-export-template', fn: name, prop, ...at });
        } else if (value.type === 'identifier') {
          // Only the exported function's own parameter maps to a caller argument;
          // a nested helper's parameter is judged where the helper is called.
          const param = innermostFunction(fn, template) === fn ? markupParameterIndex(fn, getNodeText(value, sourceCode), sourceCode, ESCAPE_FNS) : -1;
          if (param >= 0) out.push({ kind: 'html-export-template', fn: name, prop: getNodeText(value, sourceCode), param, ...at });
        }
      }
    }
  }
  return out;
}

/** The `command-injection` candidate for a shell call whose command is unsafe. */
function commandInjectionCandidate(node: ASTNode, sourceCode: string, filePath: string): SecurityCandidate | null {
  const fn = node.children?.[0];
  if (fn?.type !== 'identifier') return null;
  const fnName = getNodeText(fn, sourceCode);
  if (!SHELL_PROCESS_FUNCTIONS.has(fnName)) return null;

  const cmd = firstArgument(node);
  if (!cmd) return null;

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

  if (!unsafe) return null;

  return {
    kind: 'command-injection',
    fnName,
    file: filePath,
    line: node.location.start.line,
    column: node.location.start.column,
  };
}

/** The `dynamic-require` candidate for a computed require/import specifier. */
function dynamicRequireCandidate(node: ASTNode, sourceCode: string, filePath: string): SecurityCandidate | null {
  const fn = node.children?.[0];
  let isForm = false;
  if (isBareRequire(node, sourceCode) || fn?.type === 'import') {
    isForm = true;
  } else if (isCreateRequireInvocation(node, sourceCode)) {
    isForm = true;
  }
  if (!isForm) return null;

  const arg = firstArgument(node);
  if (!arg || !fn) return null;
  if (isLiteralNode(arg)) return null;

  return {
    kind: 'dynamic-require',
    argText: getNodeText(arg, sourceCode),
    calleeText: getNodeText(fn, sourceCode),
    file: filePath,
    line: node.location.start.line,
    column: node.location.start.column,
  };
}

/**
 * The value a template substitution interpolates, or null when it cannot carry
 * markup: an escaping call, or anything but a `||`/`??` chain whose fallbacks
 * are string constants around the value.
 */
function substitutedValue(sub: ASTNode, sourceCode: string): ASTNode | null {
  const expr = sub.children?.[0];
  if (!expr) return null;
  if (isEscapeCall(expr, sourceCode, ESCAPE_FNS)) return null;
  let value: ASTNode = expr;
  while (value.type === 'binary_expression') {
    const opNode = getFieldNode(value, 'operator');
    const op = opNode ? getNodeText(opNode, sourceCode).trim() : null;
    if (op !== '||' && op !== '??') return null;
    const left = getFieldNode(value, 'left');
    const right = getFieldNode(value, 'right');
    if (!left || !right) return null;
    if (!isStringConstant(right)) return null;
    value = left;
  }
  return value;
}

/** Resolve one template substitution to a `prop`-carrying candidate, or null. */
function interpolationCandidate(sub: ASTNode, sourceCode: string, filePath: string, template: ASTNode, params: ParameterIndex): SecurityCandidate | null {
  const value = substitutedValue(sub, sourceCode);
  if (!value) return null;
  if (value.type === 'identifier') {
    const name = getNodeText(value, sourceCode);
    if (!isUnescapedParameter(template, name, params, sourceCode, ESCAPE_FNS)) return null;
    return { kind: 'unescaped-html', prop: name, file: filePath, line: sub.location.start.line, column: sub.location.start.column };
  }
  if (value.type !== 'member_expression') return null;
  const prop = memberPropertyName(value, sourceCode);
  if (!prop || isNonMarkupMember(value, params, sourceCode)) return null;
  return {
    kind: 'unescaped-html',
    prop,
    file: filePath,
    line: sub.location.start.line,
    column: sub.location.start.column,
  };
}

/**
 * A sink-reaching template's substitutions outside `<script>`/`<style>`: a
 * substitution there (JSON serialization, CSS variables) is not an HTML
 * interpolation.
 * @param template - A `template_string` node.
 * @param sourceCode - The file's source text.
 * @returns The substitutions in HTML context, in order.
 */
export function htmlSubstitutions(template: ASTNode, sourceCode: string): ASTNode[] {
  const out: ASTNode[] = [];
  let scriptDepth = 0;
  let styleDepth = 0;
  for (const child of template.children ?? []) {
    if (child.type === 'string_fragment') {
      const text = getNodeText(child, sourceCode);
      const openScript = (text.match(/<script\b/gi) ?? []).length;
      const closeScript = (text.match(/<\/script\s*>/gi) ?? []).length;
      const openStyle = (text.match(/<style\b/gi) ?? []).length;
      const closeStyle = (text.match(/<\/style\s*>/gi) ?? []).length;
      scriptDepth = Math.max(0, scriptDepth + openScript - closeScript);
      styleDepth = Math.max(0, styleDepth + openStyle - closeStyle);
    } else if (child.type === 'template_substitution' && scriptDepth === 0 && styleDepth === 0) {
      out.push(child);
    }
  }
  return out;
}

/**
 * One file's security constructs as `SecurityCandidate[]`.
 *
 * @param file - The parsed file whose security constructs are projected.
 * @returns The file's command-injection, dynamic-require, and HTML-sink candidates.
 */
export function extractSecurityCandidates(file: ReaderFile): SecurityCandidate[] {
  const ownReader = SECURITY_READERS[file.format];
  if (ownReader) return ownReader(file);
  const out: SecurityCandidate[] = [];
  const sourceCode = file.source;
  const filePath = file.file;

  walkAST(file.ast.root, (node) => {
    if (node.type !== 'call_expression') return;
    const inj = commandInjectionCandidate(node, sourceCode, filePath);
    if (inj) out.push(inj);
    const req = dynamicRequireCandidate(node, sourceCode, filePath);
    if (req) out.push(req);
  });

  const { templates, externalCalls, decodedReads } = htmlSinkFlow(file.ast, sourceCode);
  for (const read of decodedReads) {
    // A decoded read is a member access, so it always names a property.
    const prop = memberPropertyName(read, sourceCode);
    if (prop === null) continue;
    out.push({
      kind: 'unescaped-html',
      prop,
      decoded: true,
      file: filePath,
      line: read.location.start.line,
      column: read.location.start.column,
    });
  }
  const params = templates.size > 0 || externalCalls.length > 0 ? indexParameters(file.ast.root, sourceCode) : undefined;
  walkAST(file.ast.root, (node) => {
    if (node.type !== 'template_string' || !templates.has(node) || !params) return;
    for (const sub of htmlSubstitutions(node, sourceCode)) {
      const c = interpolationCandidate(sub, sourceCode, filePath, node, params);
      if (c) out.push(c);
    }
  });
  for (const call of externalCalls) {
    const callee = call.children?.[0];
    if (!callee || !params) continue;
    out.push({
      kind: 'html-sink-call',
      callee: getNodeText(callee, sourceCode),
      language: getLanguageFromPath(filePath),
      argSafe: argumentSafety(call, params, sourceCode, ESCAPE_FNS),
      file: filePath,
      line: call.location.start.line,
      column: call.location.start.column,
    });
  }
  out.push(...exportTemplateCandidates(file.ast, sourceCode, filePath));

  return out;
}

// ── Go ────────────────────────────────────────────────────────────────────────

/** Programs that interpret their next-after-flag argument as a shell script. */
const GO_SHELLS = new Set(['sh', 'bash', 'zsh', '/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/env', 'cmd', 'cmd.exe', 'powershell', 'pwsh']);
/** The flag after which a shell reads its script: `-c`, or a single-dash
 *  cluster containing `c` (`-lc`, `-ec`, `-euc`); `/c` for cmd; `-Command` /
 *  `-c` for PowerShell. */
const GO_SHELL_SCRIPT_FLAG = /^(?:-[A-Za-z]*c[A-Za-z]*|\/[cC]|-Command)$/;

/** html/template conversions that mark a value as already safe, so the
 *  template does not escape it. */
const GO_TRUSTED_TEMPLATE_TYPES = /^template\.(HTML|HTMLAttr|JS|JSStr|URL|CSS|Srcset)$/;

function goArgs(call: ASTNode): ASTNode[] {
  return listedArguments(call.children?.find((c) => c.type === 'argument_list'));
}

function goLiteralValue(node: ASTNode, file: ReaderFile): string | null {
  if (!file.adapter.isStringLiteral(node)) return null;
  return getNodeText(node, file.source).slice(1, -1);
}

/**
 * Go's command-injection and unescaped-HTML candidates.
 *
 * - `exec.Command` / `exec.CommandContext` is a candidate when the program is
 *   computed, or when a shell runs a computed script (`sh -c <expr>`). A
 *   literal program with separate arguments runs no shell and is safe.
 * - `template.HTML(x)` (and JS/URL/CSS/HTMLAttr/JSStr/Srcset) with a
 *   non-literal argument tells html/template not to escape `x`.
 */
function extractGoSecurityCandidates(file: ReaderFile): SecurityCandidate[] {
  const out: SecurityCandidate[] = [];
  walkAST(file.ast.root, (node) => {
    if (node.type !== 'call_expression') return;
    const callee = node.children?.[0];
    if (!callee || callee.type !== 'selector_expression') return;
    const fnName = getNodeText(callee, file.source);
    const at = { file: file.file, line: node.location.start.line, column: node.location.start.column };

    if (fnName === 'exec.Command' || fnName === 'exec.CommandContext') {
      const args = goArgs(node).slice(fnName === 'exec.CommandContext' ? 1 : 0);
      if (args.length === 0) return;
      // A program or script is safe when it is proven to carry no caller value:
      // a literal, or a constant/variable assigned only literals (`gitBin`).
      // A value-free-given-siblings command is emitted with those names for
      // the rule to settle across the package.
      const raw = (a: ASTNode): GoSyntaxNode => getRawNode(a);
      const program = goLiteralValue(args[0], file);
      let judged: ASTNode | undefined = program === null ? args[0] : undefined;
      const shell = program !== null && GO_SHELLS.has(program);
      if (shell) {
        const flag = args.findIndex((a, i) => i > 0 && GO_SHELL_SCRIPT_FLAG.test(goLiteralValue(a, file) ?? ''));
        judged = flag > 0 ? args[flag + 1] : undefined;
      }
      if (judged === undefined || isGoValueFree(raw(judged))) return;
      const siblingConstants = goValueFreePackageNames(raw(judged)) ?? undefined;
      out.push({
        kind: 'command-injection', fnName, ...at, ...(siblingConstants ? { siblingConstants } : {}),
        ...(shell ? { shell } : {}), value: getNodeText(judged, file.source),
      });
      return;
    }

    if (GO_TRUSTED_TEMPLATE_TYPES.test(fnName)) {
      const [arg] = goArgs(node);
      if (arg && goLiteralValue(arg, file) === null) {
        out.push({ kind: 'unescaped-html', prop: getNodeText(arg, file.source), ...at });
      }
    }
  });
  return out;
}

/** Languages with their own security-candidate reader; any other is read as TypeScript. */
const SECURITY_READERS: Readonly<Record<string, typeof extractGoSecurityCandidates>> = { go: extractGoSecurityCandidates };
