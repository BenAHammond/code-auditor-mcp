/**
 * The plain-data catalog a language's package ecosystem supplies to the shared
 * receiver classifier: which modules and globals are the runtime's own, and which
 * packages export which database handle types.
 */

/**
 * What a language's package ecosystem proves about a name, as plain data the
 * shared receiver classifier reads (`RootResolutionEnv.catalog`).
 */
export interface HandleCatalog {
  /** True when the specifier names a module of the runtime itself (never a database client). */
  readonly isPlatformModule: (specifier: string) => boolean;
  /** True when the name is a runtime global (never a database client). */
  readonly isGlobalName: (name: string) => boolean;
  /** The handle type names a database package exports, or undefined when the package is not a database package. */
  readonly handleTypesFor: (specifier: string) => ReadonlySet<string> | undefined;
  /** The database packages declaring a handle type of this name, or undefined when none does. */
  readonly packagesDeclaringHandleType: (name: string) => ReadonlySet<string> | undefined;
}

/** A catalog that proves nothing: a language whose receivers resolve elsewhere. */
export const EMPTY_HANDLE_CATALOG: HandleCatalog = {
  isPlatformModule: () => false,
  isGlobalName: () => false,
  handleTypesFor: () => undefined,
  packagesDeclaringHandleType: () => undefined,
};
