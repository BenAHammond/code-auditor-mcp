/**
 * Is a JavaScript/TypeScript module specifier a package — something installed
 * from a registry or built into the runtime — rather than the project's own
 * code reached by a relative path or an alias?
 *
 * Judged from the specifier's shape, with npm's package-name rules as the
 * oracle (validate-npm-package-name: lower-case, URL-safe, optional `@scope/`).
 * Alias conventions are not package names under those rules: `@/lib/db` has an
 * empty scope, `#internal` is a package.json subpath import, and `~/` is the
 * home-directory alias convention. A bare tsconfig `paths` alias that happens
 * to be a valid package name (`components/Button`) cannot be told apart by
 * shape; callers holding the tsconfig resolve it first.
 */

/** npm's package-name grammar: an optional `@scope/`, then the name. Upper
 *  case is allowed: npm still serves legacy names like `JSONStream`. */
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-][a-z0-9-._~]*$/i;

/**
 * The package name a specifier imports (`@scope/pkg` from `@scope/pkg/sub`,
 * `pkg` from `pkg/sub`).
 *
 * @param specifier A bare module specifier.
 * @returns The leading one or two path segments.
 */
function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/**
 * Does this specifier name a package (installed or runtime built-in)?
 *
 * @param specifier The module specifier as written.
 * @returns True for `react`, `@scope/pkg/sub`, `node:fs`; false for `./x`,
 *          `/abs`, `@/x`, `~/x`, `#x`.
 */
export function isPackageSpecifier(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  if (specifier.startsWith('.') || specifier.startsWith('/')) return false;
  const name = packageNameOf(specifier);
  return name !== '~' && NPM_PACKAGE_NAME.test(name);
}

/** The suffixes a relative TS/JS module specifier may resolve to on disk, in lookup order. */
export const TS_EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'];
