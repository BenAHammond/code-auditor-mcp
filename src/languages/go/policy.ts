/** Where Go is judged differently on purpose (see languages/policies.ts). */

import type { LanguagePolicy } from '../policies.js';

/** Go resolves database receivers through bindings shared across a package. */
export const GO_POLICY: LanguagePolicy = { duplicateScope: 'file', receiverModel: 'package-scoped' };
