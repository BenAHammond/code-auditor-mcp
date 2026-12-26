/**
 * What a JSON file supplies to the phase: its `json-document` fact.
 */
import { extractJsonDocument } from './document.js';

/** JSON's fact declaration: `.json` files supply `json-document`, read from
 *  the source with value and key positions from the adapter's tree. */
export const JSON_FACTS = {
  formats: ['json'],
  supplies: { 'json-document': { read: extractJsonDocument } },
} as const;
