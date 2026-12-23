/**
 * Spec-19 item 23 — value and type-only imports of one module.
 * A value import beside a type-only import of the same module is not a
 * duplicate (the type-only discriminant); 0 findings.
 */

import axios from 'axios';

import type { AxiosResponse } from 'axios';

export async function fetchConfig(url: string): Promise<AxiosResponse> {
  return axios.get(url);
}
