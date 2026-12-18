/**
 * The reason strings for a receiver root whose binding was found but proved
 * neither a database handle nor not-one. Shared by the TS and Go resolvers:
 * both phrase every binding kind the same way except a bare field.
 */

/**
 * The shared shape a resolution implementation reduces its per-format binding to
 * before describing *why* a root stayed `unproven`. TS `Binding` and Go
 * `GoBinding` are both structurally assignable to it; the extra Go field
 * (`returnTypeText`) and the `ASTNode`/`RawNode` value nodes are irrelevant to a
 * reason string (only their truthiness is read).
 */
export interface UnprovenBinding {
  readonly kind: string;
  readonly source?: string;
  readonly typeText?: string;
  readonly value?: unknown;
}

/**
 * The one word the TS/Go `field` reason genuinely differs on: a bare declaration
 * (no initializer) is a `class field` in TS and a `struct field` in Go. The
 * initializer case (`field initializer`) is identical in both, so it is not a
 * parameter.
 */
export type UnprovenFieldWording = string;

/** The TS word for an unproven, un-annotated `field` declaration. */
export const TYPESCRIPT_FIELD_WORDING: UnprovenFieldWording = 'class field';

/** The Go word for an unproven, un-annotated `field` declaration. */
export const GO_FIELD_WORDING: UnprovenFieldWording = 'struct field';

/**
 * Why a found binding left its root `unproven`, phrased by binding kind.
 * @param binding - The root's binding in the file scope chain.
 * @param fieldNoValueWord - The format's word for an un-annotated field
 *                           (`class field` / `struct field`).
 * @returns A human-readable reason.
 */
export function describeUnprovenBinding(binding: UnprovenBinding, fieldNoValueWord: UnprovenFieldWording): string {
  switch (binding.kind) {
    case 'import':
      return `imports from '${binding.source ?? '?'}' — an unrecognized package (not in the database-packages manifest)`;
    case 'parameter':
      return binding.typeText ? `parameter type \`${binding.typeText}\` is indeterminate` : 'is an un-annotated parameter';
    case 'variable':
      if (binding.typeText) return `declared type \`${binding.typeText}\` is indeterminate`;
      return binding.value ? 'is an un-annotated factory return' : 'is an un-annotated declaration';
    case 'field':
      if (binding.typeText) return `field type \`${binding.typeText}\` is indeterminate`;
      return binding.value ? 'is an un-annotated field initializer' : `is an un-annotated ${fieldNoValueWord}`;
    case 'function':
    case 'method':
      return 'is a function reference without a DB return type';
    case 'class':
      return 'is a class reference without DB provenance';
    case 'type':
      return 'is a local type name';
    default:
      return 'is indeterminate';
  }
}
