/**
 * The Tailwind class resolver the phase hands rules: the shared utility
 * expander, initialised against the project's Tailwind setup (config file,
 * theme CSS, compile probe), which it reads from disk.
 */

import { getTailwindExpander } from '../styles/tailwindUtilityExpander.js';
import type { TailwindClassResolver } from './types.js';

/**
 * A resolver provider bound to one project root.
 *
 * @param projectRoot - The project the resolver reads, if known.
 * @returns A function that initialises the shared expander for the project
 *   and returns it.
 */
export function tailwindClassesFor(projectRoot: string | undefined): () => Promise<TailwindClassResolver> {
  return async () => {
    const expander = getTailwindExpander();
    await expander.init({ projectRoot, useProjectConfig: true });
    return expander;
  };
}
