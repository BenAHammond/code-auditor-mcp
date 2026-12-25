/**
 * The three syntax shapes every reader takes apart: a call (what it is called
 * on, and the called name), a member access (object and property), and a
 * string literal's value. Each adapter declares where its grammar keeps them
 * in a `ShapeGrammar` table, and the functions here answer from that table,
 * so the readers never name a grammar node and every language answers alike.
 */

import type { SyntaxNode } from './tree-sitter/syntaxTree.js';
import type { ASTNode, AssignmentParts, BinaryParts, CallTarget, ConditionalParts, DeclaredValue, ForEachParts, MemberAccess, NodeKind, RecordEntry, RecordParts } from './types.js';
import { findMatchingNodes } from './nodeIndex.js';
import { getRawNode } from './tree-sitter/rawNode.js';
import { stripSqlQuotes } from './provenance/sqlLiteral.js';

/** Where one grammar keeps calls, member accesses and string literals. */
export interface ShapeGrammar {
  /** Call node type → the field holding its callee. */
  readonly calls: Readonly<Record<string, string>>;
  /** Plain name-reference node types (`identifier`). */
  readonly identifiers: ReadonlySet<string>;
  /** Member-access node type → [object field, property field]. */
  readonly members: Readonly<Record<string, readonly [string, string]>>;
  /** Literal types whose body is unescaped to its runtime value. */
  readonly escapedStrings: ReadonlySet<string>;
  /** Literal types whose body is taken verbatim (Go raw strings). */
  readonly rawStrings: ReadonlySet<string>;
  /** Child types that make a literal dynamic (a template substitution). */
  readonly interpolations: ReadonlySet<string>;
  /** String literal types that may hold interpolations (TypeScript's backtick template); empty when the language has none. */
  readonly templates?: ReadonlySet<string>;
  /** Construction node type → field holding the constructed type (`new X()` → `X`); absent when the language has no constructor syntax. */
  readonly constructions?: Readonly<Record<string, string>>;
  /** Literal type → field holding its body verbatim, for delimiters that are not quote marks (Lua `[[…]]`). */
  readonly contentFields?: Readonly<Record<string, string>>;
  /** Node types the grammar wraps around a callee that are not part of it (TypeScript parses `await f<T>(x)` with the callee `await f`). */
  readonly calleeWrappers?: ReadonlySet<string>;
  /** Object-literal node types and where their keys sit; absent when the language has none. */
  readonly records?: Readonly<Record<string, RecordShape>>;
  /** Declaration node type → [field holding the bound names, field holding the values]; absent when the language has none. */
  readonly declarators?: Readonly<Record<string, readonly [string, string]>>;
  /** Node types that hold a comma-separated list of names or values in a declaration (Go's `expression_list`). */
  readonly lists?: ReadonlySet<string>;
  /** Node types that only group one expression in parentheses. */
  readonly parentheses?: ReadonlySet<string>;
  /** Node types that await one expression (TypeScript `await x`); absent when the language has none. */
  readonly awaits?: ReadonlySet<string>;
  /** Node types that only assert a type on one expression (`x!`, `x as T`), the expression first. */
  readonly assertions?: ReadonlySet<string>;
  /** Index-access node type → the field holding the indexed object (`a[i]` → `a`). */
  readonly indexes?: Readonly<Record<string, string>>;
  /** For-each loop node types and where they keep their parts by field; absent when the grammar's for-each is not described (Lua keeps its parts in unnamed children). */
  readonly forEach?: Readonly<Record<string, ForEachShape>>;
  /** Node types that open a function body of their own: declarations, methods, closures and lambdas. */
  readonly functions?: ReadonlySet<string>;
  /** Declarator / assignment node type → the fields holding its targets and its value(s) (`q = …`, `const q = …`). */
  readonly assignments?: Readonly<Record<string, readonly [string, string]>>;
  /** Declaration node types that only group declarators (`const a = 1, b = 2`); their declarator children are read. */
  readonly declarationGroups?: ReadonlySet<string>;
  /** Binary-operation node types, read through tree-sitter's `left` / `operator` / `right` fields. */
  readonly binaries?: ReadonlySet<string>;
  /** Conditional-expression node types, read through `condition` / `consequence` / `alternative` fields. */
  readonly conditionals?: ReadonlySet<string>;
  /** Address-of node type → its operand field, for `&x` (read only when the `operator` field is `&`). */
  readonly addressOf?: Readonly<Record<string, string>>;
  /** Node types of a plain literal value: strings, numbers, booleans, null. */
  readonly plainLiterals?: ReadonlySet<string>;
  /** Spread node types (`...xs`), whose sole operand is the spread value. */
  readonly spreads?: ReadonlySet<string>;
  /** Control-flow block node types: if, loops, switch / select, try. */
  readonly controlBlocks?: ReadonlySet<string>;
  /** Node types an expression ends at when climbing out of it: statements, declarators, blocks. */
  readonly statementBoundaries?: ReadonlySet<string>;
  /** Comment node types. */
  readonly comments?: ReadonlySet<string>;
  /** Node types that declare a type rather than hold code. */
  readonly typeDeclarations?: ReadonlySet<string>;
  /** Node types of a value that can never be text: numbers, booleans, null, regexes, collections, functions, classes, spreads. */
  readonly nonTextValues?: ReadonlySet<string>;
  /** Return-statement node types; the returned value is the first named child. */
  readonly returns?: ReadonlySet<string>;
}

/** Where one for-each loop kind keeps its element, iterable and body. */
export interface ForEachShape {
  /** The child node type holding element and iterable, when they sit in a clause (Go's `range_clause`). */
  readonly clause?: string;
  readonly element: string;
  readonly iterable: string;
  /** The field holding the body, on the loop node itself. */
  readonly body: string;
}

/** Where one object-literal kind keeps its entries' keys. */
export interface RecordShape {
  /** The field holding the entries, when they are not direct children (Go's `literal_value`). */
  readonly body?: string;
  /** Entry node type → the field holding its key, or `''` when the entry is itself the key (`{ model }`). */
  readonly entries: Readonly<Record<string, string>>;
  /** A node type the grammar wraps around a key or value (Go's `literal_element`). */
  readonly keyWrapper?: string;
  /** Entry node type → the field holding its value, or `''` when the entry is itself the value; an entry type absent here has none (a method). */
  readonly values?: Readonly<Record<string, string>>;
  /** The field naming the literal's own type, when the grammar's literal states one (Go's `type`). */
  readonly typeField?: string;
  /** Type node kinds that name a declared type (not a spelled-out `map[K]V` or `struct{…}`). */
  readonly namedTypes?: ReadonlySet<string>;
}

/** The wrapped child of `node` backed by the raw node `raw`. */
function wrapped(node: ASTNode, raw: SyntaxNode | null): ASTNode | null {
  if (!raw) return null;
  return node.children?.find((c) => getRawNode(c).id === raw.id) ?? null;
}

/**
 * A member access split into object and property: `a.b` gives `a` and `b`.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The object node and property name, or null for anything that is not a member access.
 */
export function memberAccessOf(grammar: ShapeGrammar, node: ASTNode): MemberAccess | null {
  const raw = getRawNode(node);
  const fields = grammar.members[raw.type];
  if (!fields) return null;
  const object = wrapped(node, raw.childForFieldName(fields[0]));
  const property = raw.childForFieldName(fields[1]);
  return object && property ? { object, property: property.text } : null;
}

/**
 * The expression a parenthesized grouping holds: `(x)` gives `x`.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The grouped expression, or null for anything that is not a grouping.
 */
export function groupedExpressionOf(grammar: ShapeGrammar, node: ASTNode): ASTNode | null {
  return grammar.parentheses?.has(node.type) ? soleOperand(node) : null;
}

/**
 * The operand of an await: `await x` gives `x`.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The awaited expression, or null for anything that is not an await.
 */
export function awaitedExpressionOf(grammar: ShapeGrammar, node: ASTNode): ASTNode | null {
  return grammar.awaits?.has(node.type) ? soleOperand(node) : null;
}

/**
 * The expression a type assertion holds: `x!`, `x as T` and `x satisfies T`
 * give `x`.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The asserted expression, or null for anything that is not a type assertion.
 */
export function assertedExpressionOf(grammar: ShapeGrammar, node: ASTNode): ASTNode | null {
  return grammar.assertions?.has(node.type) ? soleOperand(node) : null;
}

/**
 * The object an index access reads from: `a[i]` gives `a`.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The indexed object, or null for anything that is not an index access.
 */
export function indexedObjectOf(grammar: ShapeGrammar, node: ASTNode): ASTNode | null {
  const raw = getRawNode(node);
  const field = grammar.indexes?.[raw.type];
  return field ? wrapped(node, raw.childForFieldName(field)) : null;
}

/**
 * A for-each loop split into the names it binds per pass, the collection it
 * iterates and its body: `for (const row of rows) {…}` gives `row`, `rows`, the
 * block; Go's `for _, row := range rows {…}` gives `_` and `row`, `rows`, the block.
 *
 * @param grammar - The file's shape table.
 * @param loop - Any node.
 * @returns The parts, or null for anything that is not a for-each loop.
 */
export function forEachPartsOf(grammar: ShapeGrammar, loop: ASTNode): ForEachParts | null {
  const raw = getRawNode(loop);
  const shape = grammar.forEach?.[raw.type];
  if (!shape) return null;
  const body = wrapped(loop, raw.childForFieldName(shape.body));
  let holder: ASTNode | null = loop;
  if (shape.clause) holder = (loop.children ?? []).find((c) => c.type === shape.clause) ?? null;
  if (!holder || !body) return null;
  const rawHolder = getRawNode(holder);
  const iterable = wrapped(holder, rawHolder.childForFieldName(shape.iterable));
  if (!iterable) return null;
  return { elements: fieldItems(grammar, holder, rawHolder, shape.element), iterable, body };
}

/** The first named child of a wrapper node: the expression it wraps. */
function soleOperand(node: ASTNode): ASTNode | null {
  return (node.children ?? []).find((c) => getRawNode(c).isNamed) ?? null;
}

/**
 * The plain names one declaration node binds, each with its initializer:
 * `const x = e` gives x ← e; `a, b := 1, 2` pairs by position; a single value
 * for several names (`row, err := q()`) initializes each of them. Destructuring
 * patterns bind no plain name here.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The bindings, or an empty list for anything that is not a declaration.
 */
export function declaredValuesOf(grammar: ShapeGrammar, node: ASTNode): DeclaredValue[] {
  const raw = getRawNode(node);
  const fields = grammar.declarators?.[raw.type];
  if (!fields) return [];
  const names = fieldItems(grammar, node, raw, fields[0]);
  const values = fieldItems(grammar, node, raw, fields[1]);
  const out: DeclaredValue[] = [];
  names.forEach((name, i) => {
    const rawName = getRawNode(name);
    if (!grammar.identifiers.has(rawName.type)) return;
    out.push({ name: rawName.text, value: (values.length === 1 ? values[0] : values[i]) ?? null });
  });
  return out;
}

/**
 * The values a declaration, declarator or assignment stores, from the grammar's
 * `assignments` and `declarationGroups` tables; null when the node is none of them.
 *
 * @param grammar - The language's shape tables.
 * @param node - The node to read.
 * @returns The stored value nodes (list nodes opened), or null.
 */
export function assignedValuesOf(grammar: ShapeGrammar, node: ASTNode): ASTNode[] | null {
  const parts = assignmentPartsOf(grammar, node);
  if (parts) return parts.values;
  if (!grammar.declarationGroups?.has(node.type)) return null;
  return (node.children ?? []).flatMap((c) => assignedValuesOf(grammar, c) ?? []);
}

/**
 * A single declarator or assignment's targets and values, from the grammar's
 * `assignments` table (list nodes opened).
 *
 * @param grammar - The language's shape tables.
 * @param node - The node to read.
 * @returns The parts, or null when the node is not a declarator or assignment.
 */
export function assignmentPartsOf(grammar: ShapeGrammar, node: ASTNode): AssignmentParts | null {
  const raw = getRawNode(node);
  const fields = grammar.assignments?.[raw.type];
  if (!fields) return null;
  return { targets: fieldItems(grammar, node, raw, fields[0]), values: fieldItems(grammar, node, raw, fields[1]) };
}

/**
 * A record literal's body, type and entries, from the grammar's `records`
 * table; an address-of (`&Config{…}`) is seen through.
 *
 * @param grammar - The language's shape tables.
 * @param node - The node to read.
 * @returns The parts, or null when the node is not a record literal.
 */
export function recordPartsOf(grammar: ShapeGrammar, node: ASTNode): RecordParts | null {
  const raw = getRawNode(node);
  const operand = grammar.addressOf?.[raw.type];
  if (operand && raw.childForFieldName('operator')?.text === '&') {
    const inner = wrapped(node, raw.childForFieldName(operand));
    return inner ? recordPartsOf(grammar, inner) : null;
  }
  const shape = grammar.records?.[raw.type];
  if (!shape) return null;
  const body = shape.body ? wrapped(node, raw.childForFieldName(shape.body)) : node;
  if (!body) return null;
  const rawType = shape.typeField ? raw.childForFieldName(shape.typeField) : null;
  const namedType = rawType && shape.namedTypes?.has(rawType.type) ? wrapped(node, rawType) : null;
  const entries: RecordEntry[] = [];
  for (const entry of body.children ?? []) {
    const type = entry.type;
    const keyField = shape.entries[type];
    const key = keyField === undefined ? null : entryPart(shape, entry, keyField);
    if (!key) continue;
    const valueField = shape.values?.[type];
    entries.push({ key, value: valueField === undefined ? null : entryPart(shape, entry, valueField) });
  }
  return { body, typed: shape.typeField !== undefined, namedType, entries };
}

/** An entry's key or value node by field (`''` = the entry itself), unwrapped from the grammar's key wrapper. */
function entryPart(shape: RecordShape, entry: ASTNode, field: string): ASTNode | null {
  if (field === '') return entry;
  const part = wrapped(entry, getRawNode(entry).childForFieldName(field));
  if (!part || part.type !== shape.keyWrapper) return part;
  return part.children?.find((c) => getRawNode(c).isNamed) ?? part;
}

/**
 * A binary operation's operator and operands, from the grammar's `binaries` table.
 *
 * @param grammar - The language's shape tables.
 * @param node - The node to read.
 * @returns The parts, or null when the node is not a binary operation.
 */
export function binaryPartsOf(grammar: ShapeGrammar, node: ASTNode): BinaryParts | null {
  const raw = getRawNode(node);
  if (!grammar.binaries?.has(raw.type)) return null;
  const operator = raw.childForFieldName('operator');
  const left = wrapped(node, raw.childForFieldName('left'));
  const right = wrapped(node, raw.childForFieldName('right'));
  return operator && left && right ? { operator: operator.text, left, right } : null;
}

/**
 * A conditional expression's test and branches, from the grammar's `conditionals` table.
 *
 * @param grammar - The language's shape tables.
 * @param node - The node to read.
 * @returns The parts, or null when the node is not a conditional expression.
 */
export function conditionalPartsOf(grammar: ShapeGrammar, node: ASTNode): ConditionalParts | null {
  const raw = getRawNode(node);
  if (!grammar.conditionals?.has(raw.type)) return null;
  const test = wrapped(node, raw.childForFieldName('condition'));
  const consequence = wrapped(node, raw.childForFieldName('consequence'));
  const alternative = wrapped(node, raw.childForFieldName('alternative'));
  return test && consequence && alternative ? { test, consequence, alternative } : null;
}

/** The wrapped nodes under `field` of `node`, with list nodes opened into their named items. */
function fieldItems(grammar: ShapeGrammar, node: ASTNode, raw: SyntaxNode, field: string): ASTNode[] {
  const out: ASTNode[] = [];
  for (const child of raw.childrenForFieldName(field)) {
    if (!child) continue;
    const item = wrapped(node, child);
    if (!item) continue;
    if (grammar.lists?.has(child.type)) out.push(...(item.children ?? []).filter((c) => getRawNode(c).isNamed));
    else out.push(item);
  }
  return out;
}

/**
 * A call's callee split into what it is called on and the called name.
 *
 * @param grammar - The file's shape table.
 * @param call - Any node.
 * @returns The callee node, plus: `a.b.c(x)` gives receiver `a.b` and name `c`;
 *   `f(x)` gives receiver null and name `f`; a callee that is neither
 *   (`(g())(x)`) gives both null. Null for anything that is not a call.
 */
export function callTargetOf(grammar: ShapeGrammar, call: ASTNode): CallTarget | null {
  const raw = getRawNode(call);
  const field = grammar.calls[raw.type];
  if (!field) return null;
  let callee = wrapped(call, raw.childForFieldName(field));
  while (callee && grammar.calleeWrappers?.has(callee.type)) {
    callee = wrapped(callee, getRawNode(callee).namedChildren.at(-1) ?? null);
  }
  if (!callee) return { callee: null, receiver: null, name: null };
  const member = memberAccessOf(grammar, callee);
  if (member) return { callee, receiver: member.object, name: member.property };
  return { callee, receiver: null, name: grammar.identifiers.has(callee.type) ? getRawNode(callee).text : null };
}

/**
 * The runtime value of a string literal with no interpolation.
 *
 * @param grammar - The file's shape table.
 * @param node - Any node.
 * @returns The unquoted, unescaped body; null for a literal with a substitution, or anything that is not a string literal.
 */
export function literalStringValueOf(grammar: ShapeGrammar, node: ASTNode): string | null {
  const raw = getRawNode(node);
  const contentField = grammar.contentFields?.[raw.type];
  if (contentField) return raw.childForFieldName(contentField)?.text ?? '';
  const verbatim = grammar.rawStrings.has(raw.type);
  if (!verbatim && !grammar.escapedStrings.has(raw.type)) return null;
  if (raw.namedChildren.some((c) => c && grammar.interpolations.has(c.type))) return null;
  return stripSqlQuotes(raw.text, { raw: verbatim });
}

/**
 * A string or template literal's pieces: each named child's text, or null for
 * an interpolation (`\`a ${x} b\`` → `a `, null, ` b`).
 *
 * @param grammar - The language's shape tables.
 * @param node - The node to read.
 * @returns The pieces, or null when the node is not a string or template literal.
 */
export function literalPiecesOf(grammar: ShapeGrammar, node: ASTNode): (string | null)[] | null {
  const raw = getRawNode(node);
  const isString = grammar.escapedStrings.has(raw.type) || grammar.rawStrings.has(raw.type)
    || (grammar.templates?.has(raw.type) ?? false) || grammar.contentFields?.[raw.type] !== undefined;
  if (!isString) return null;
  return raw.namedChildren.filter((c): c is SyntaxNode => c !== null).map((c) => (grammar.interpolations.has(c.type) ? null : c.text));
}

/**
 * Whether the node is a template literal: a string literal kind that may hold
 * interpolations (TypeScript's backtick string), with or without any.
 * @param grammar The language's shape table.
 * @param node Any node.
 * @returns true for a template literal; always false in a language without them.
 */
export function isTemplateLiteralOf(grammar: ShapeGrammar, node: ASTNode): boolean {
  return grammar.templates?.has(node.type) ?? false;
}

/**
 * The type a construction builds: `Database` in `new Database(path)`, `pg.Pool`
 * in `new pg.Pool()`. Null for anything that is not a construction, and in a
 * language without constructor syntax.
 * @param grammar The language's shape table.
 * @param node Any node.
 * @returns The constructed-type node, or null.
 */
export function constructedTypeOf(grammar: ShapeGrammar, node: ASTNode): ASTNode | null {
  const raw = getRawNode(node);
  const field = grammar.constructions?.[raw.type];
  return field ? wrapped(node, raw.childForFieldName(field)) : null;
}

/**
 * The keys an object literal names: `model` and `env` in `{ model, env: e }`,
 * `Model` in Go's `Opts{Model: m}`, `model` in Lua's `{ model = m }`. A string
 * key counts by its text; a computed key, a spread and a positional entry name
 * nothing.
 * @param grammar The language's shape table.
 * @param node Any node.
 * @returns The keys in source order, or null for anything that is not an object literal.
 */
export function objectKeysOf(grammar: ShapeGrammar, node: ASTNode): string[] | null {
  const raw = getRawNode(node);
  const shape = grammar.records?.[raw.type];
  if (!shape) return null;
  const holder = shape.body ? raw.childForFieldName(shape.body) : raw;
  const keys: string[] = [];
  for (const entry of holder?.namedChildren ?? []) {
    const field = entry ? shape.entries[entry.type] : undefined;
    if (!entry || field === undefined) continue;
    const key = field === '' ? entry : entry.childForFieldName(field);
    const inner = key?.type === shape.keyWrapper ? key?.namedChild(0) : key;
    const text = inner ? keyName(grammar, inner) : null;
    if (text) keys.push(text);
  }
  return keys;
}

/** A key node's name: a bare name as written, a string key unquoted; null for a computed key. */
function keyName(grammar: ShapeGrammar, key: SyntaxNode): string | null {
  if (grammar.escapedStrings.has(key.type) || grammar.rawStrings.has(key.type) || grammar.contentFields?.[key.type]) {
    return key.text.slice(1, -1) || null;
  }
  return /^[A-Za-z_$][\w$]*$/.test(key.text) ? key.text : null;
}

/** Any class constructor, for {@link withShapes}. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TypeScript's mixin rule (TS2545) requires a single `...args: any[]` constructor parameter; `unknown[]` is refused.
type Constructor = new (...args: any[]) => object;

/**
 * Give an adapter class every shape primitive of the seam, each answered from
 * one grammar table: the one generic implementation behind callTarget,
 * memberAccess, the literal readers, declarations, expression wrappers and
 * for-each loops. An adapter supplies only its {@link ShapeGrammar}.
 *
 * @param Base - The adapter's class so far.
 * @param grammar - The adapter's shape table.
 * @returns `Base` extended with the shape primitives.
 */
export function withShapes<TBase extends Constructor>(Base: TBase, grammar: ShapeGrammar) {
  // The grammar types of each kind: a call is any type the table names a callee field for.
  const kindTypes: Record<NodeKind, string[]> = { call: Object.keys(grammar.calls) };
  const noName = (): null => null;
  return class Shapes extends Base {
    nodesOfKind(root: ASTNode, kind: NodeKind): ASTNode[] {
      return findMatchingNodes(root, { type: kindTypes[kind] }, noName);
    }

    callTarget(call: ASTNode): CallTarget | null {
      return callTargetOf(grammar, call);
    }

    memberAccess(node: ASTNode): MemberAccess | null {
      return memberAccessOf(grammar, node);
    }

    literalStringValue(node: ASTNode): string | null {
      return literalStringValueOf(grammar, node);
    }

    isTemplateLiteral(node: ASTNode): boolean {
      return isTemplateLiteralOf(grammar, node);
    }

    constructedType(node: ASTNode): ASTNode | null {
      return constructedTypeOf(grammar, node);
    }

    objectKeys(node: ASTNode): string[] | null {
      return objectKeysOf(grammar, node);
    }

    declaredValues(node: ASTNode): DeclaredValue[] {
      return declaredValuesOf(grammar, node);
    }

    groupedExpression(node: ASTNode): ASTNode | null {
      return groupedExpressionOf(grammar, node);
    }

    awaitedExpression(node: ASTNode): ASTNode | null {
      return awaitedExpressionOf(grammar, node);
    }

    assertedExpression(node: ASTNode): ASTNode | null {
      return assertedExpressionOf(grammar, node);
    }

    indexedObject(node: ASTNode): ASTNode | null {
      return indexedObjectOf(grammar, node);
    }

    forEachParts(loop: ASTNode): ForEachParts | null {
      return forEachPartsOf(grammar, loop);
    }

    isFunctionBoundary(node: ASTNode): boolean {
      return grammar.functions?.has(node.type) ?? false;
    }

    assignedValues(node: ASTNode): ASTNode[] | null {
      return assignedValuesOf(grammar, node);
    }

    assignmentParts(node: ASTNode): AssignmentParts | null {
      return assignmentPartsOf(grammar, node);
    }

    recordParts(node: ASTNode): RecordParts | null {
      return recordPartsOf(grammar, node);
    }

    isNonTextValue(node: ASTNode): boolean {
      return grammar.nonTextValues?.has(node.type) ?? false;
    }

    returnedValue(node: ASTNode): ASTNode | null {
      if (!grammar.returns?.has(node.type)) return null;
      return wrapped(node, getRawNode(node).firstNamedChild);
    }

    isPlainLiteral(node: ASTNode): boolean {
      return grammar.plainLiterals?.has(node.type) ?? false;
    }

    literalPieces(node: ASTNode): (string | null)[] | null {
      return literalPiecesOf(grammar, node);
    }

    spreadOperand(node: ASTNode): ASTNode | null {
      return grammar.spreads?.has(node.type) ? soleOperand(node) : null;
    }

    interpolatedValues(node: ASTNode): ASTNode[] | null {
      if (!(grammar.templates?.has(node.type) ?? false)) return null;
      return (node.children ?? [])
        .filter((c) => grammar.interpolations.has(c.type))
        .map((c) => soleOperand(c))
        .filter((c): c is ASTNode => c !== null);
    }

    isControlBlock(node: ASTNode): boolean {
      return grammar.controlBlocks?.has(node.type) ?? false;
    }

    isStatementBoundary(node: ASTNode): boolean {
      return grammar.statementBoundaries?.has(node.type) ?? false;
    }

    isComment(node: ASTNode): boolean {
      return grammar.comments?.has(node.type) ?? false;
    }

    isTypeDeclaration(node: ASTNode): boolean {
      return grammar.typeDeclarations?.has(node.type) ?? false;
    }

    binaryParts(node: ASTNode): BinaryParts | null {
      return binaryPartsOf(grammar, node);
    }

    conditionalParts(node: ASTNode): ConditionalParts | null {
      return conditionalPartsOf(grammar, node);
    }
  };
}
