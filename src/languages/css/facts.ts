/**
 * The fact kinds CSS and SCSS supply (see ../languageFacts.ts).
 */
import type { LanguageFacts } from '../languageFacts.js';
import { CSS_SYNTAX_COUNTS as C } from './syntaxCounts.js';
import { extractStylesCss } from '../readers/stylesCss.js';

/** The fact kinds CSS and SCSS supply, assembled into the producer table by src/phase/producers.ts. */
export const CSS_FACTS = {
  formats: ['css', 'scss'],
  supplies: {
    'style-declarations': { read: (f) => [extractStylesCss(f)], count: C.declarations },
  },
} as const satisfies LanguageFacts;
