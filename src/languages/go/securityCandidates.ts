/**
 * Go's security candidates: computed `exec.Command` programs and scripts, and
 * html/template trusted-type conversions of non-literal values. Read through
 * the adapter's call, member and literal primitives.
 */
import type { ReaderFile } from '../readerFile.js';
import type { SecurityCandidate } from '../../facts/security.js';
import { walkAST, getNodeText } from '../adapterBridge.js';
import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { isGoValueFree, goValueFreePackageNames, type GoSyntaxNode } from './goSqlSafety.js';

/** Programs that interpret their next-after-flag argument as a shell script. */
const GO_SHELLS = new Set(['sh', 'bash', 'zsh', '/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/env', 'cmd', 'cmd.exe', 'powershell', 'pwsh']);
/** The flag after which a shell reads its script: `-c`, or a single-dash
 *  cluster containing `c` (`-lc`, `-ec`, `-euc`); `/c` for cmd; `-Command` /
 *  `-c` for PowerShell. */
const GO_SHELL_SCRIPT_FLAG = /^(?:-[A-Za-z]*c[A-Za-z]*|\/[cC]|-Command)$/;

/** html/template conversions that mark a value as already safe, so the
 *  template does not escape it. */
const GO_TRUSTED_TEMPLATE_TYPES = /^template\.(HTML|HTMLAttr|JS|JSStr|URL|CSS|Srcset)$/;

function goLiteralValue(node: ASTNode, file: ReaderFile): string | null {
  return file.adapter.literalStringValue(node);
}

/**
 * Go's command-injection and unescaped-HTML candidates.
 *
 * - `exec.Command` / `exec.CommandContext` is a candidate when the program is
 *   computed, or when a shell runs a computed script (`sh -c <expr>`). A
 *   literal program with separate arguments runs no shell and is safe.
 * - `template.HTML(x)` (and JS/URL/CSS/HTMLAttr/JSStr/Srcset) with a
 *   non-literal argument tells html/template not to escape `x`.
 *
 * @param file - The parsed Go file.
 * @returns Its command-injection and unescaped-HTML candidates; empty when it has none.
 */
export function extractGoSecurityCandidates(file: ReaderFile): SecurityCandidate[] {
  const out: SecurityCandidate[] = [];
  walkAST(file.ast.root, (node) => {
    const callee = file.adapter.callTarget(node)?.callee;
    if (!callee || !file.adapter.memberAccess(callee)) return;
    const fnName = getNodeText(callee, file.source);
    const at = { file: file.file, line: node.location.start.line, column: node.location.start.column };

    if (fnName === 'exec.Command' || fnName === 'exec.CommandContext') {
      const args = file.adapter.callArguments(node).slice(fnName === 'exec.CommandContext' ? 1 : 0);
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
      const [arg] = file.adapter.callArguments(node);
      if (arg && goLiteralValue(arg, file) === null) {
        out.push({ kind: 'unescaped-html', prop: getNodeText(arg, file.source), ...at });
      }
    }
  });
  return out;
}
