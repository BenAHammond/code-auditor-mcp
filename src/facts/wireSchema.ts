/**
 * Wire schemas: the JSON shapes a program sends or reads, with nothing
 * language-specific left in them.
 *
 * A language reader (`src/languages/<lang>/wireSchemas.ts`) turns its own type
 * declarations into these records: JSON field names as they travel (Go json
 * tags applied), kinds folded to one spelling (`list<string>`, `map<string,number>`,
 * `string` for a date), and requiredness decided by that language's rules. The
 * contract comparison (`src/core/wireContract.ts`) reads only these records.
 *
 * Everything here is plain, serializable data (strings, numbers, booleans,
 * arrays, records): no classes, no functions, no syntax nodes. That is the
 * boundary a native core can take over unchanged, each interface a struct.
 */

/** One field of a JSON object shape. */
export interface WireField {
  /** The field's name in the JSON. */
  readonly name: string;
  /**
   * Its JSON kind in the shared spelling: `string`, `number`, `boolean`,
   * `null`, `any`, `list<K>`, `map<K,V>`, an inline object (`{ … }`), or the
   * name of another declared type (an object, unless an alias says otherwise).
   */
  readonly kind: string;
  /** The type as the source spells it, for messages. */
  readonly declared: string;
  /** Always present when the shape is sent. */
  readonly required: boolean;
}

/** Which end of the API a language's declarations describe. */
export type WireSide = 'server' | 'client';

/** One declared JSON object shape. */
export interface WireSchema {
  readonly name: string;
  /** The reader's language, an opaque label: shapes pair only across labels. */
  readonly language: string;
  readonly side: WireSide;
  readonly file: string;
  readonly line: number;
  readonly fields: readonly WireField[];
  /**
   * Declared types whose fields this shape carries as its own (an untagged
   * embedded Go struct). A name no schema of this language declares makes
   * the shape open: it has fields this corpus cannot see.
   */
  readonly includes: readonly string[];
}

/** A named type that is a primitive on the wire (`type Kind string`). */
export interface WireAlias {
  readonly name: string;
  readonly language: string;
  /** The primitive kind it stands for. */
  readonly kind: string;
}

/** One file's wire facts. */
export interface WireSchemaFact {
  readonly file: string;
  readonly language: string;
  readonly schemas: readonly WireSchema[];
  readonly aliases: readonly WireAlias[];
  /** Property names the file's code reads or writes as a value (`raw.user_id`,
   *  `{ user_id: … }`); not names a type only declares. */
  readonly reads: readonly string[];
  /** Keys the file's code writes into hand-built objects (`map[string]any{"status": …}`). */
  readonly sends: readonly string[];
  /** Type names the file's code names: type references and imported or
   *  exported names. A read counts as converting a type only in a file that
   *  names it (or declares it). Absent when the language's reader does not
   *  collect them; then every read in that language counts, as before. */
  readonly refers?: readonly string[];
}
