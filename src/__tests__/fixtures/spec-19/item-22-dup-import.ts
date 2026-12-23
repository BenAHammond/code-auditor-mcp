/**
 * Spec-19 item 22 — duplicate-import within one file.
 * Two statements import 'lodash' in this file; they should be one import, so
 * duplicate-import reports the pair (1 finding).
 */

import { debounce } from 'lodash';

import { throttle } from 'lodash';

export function useDebouncedSearch(delay: number) {
  const search = debounce((q: string) => q, delay);
  const flush = throttle(() => {}, delay);
  return { search, flush };
}
