/**
 * Spec-19 item 21 — duplicate-import within one file.
 * Two statements import 'react' in this file; they should be one import, so
 * duplicate-import reports the pair (1 finding).
 */

import { useState } from 'react';

import { useEffect } from 'react';

import { z } from 'zod';

export function FormInput({ label }: { label: string }) {
  const [value, setValue] = useState('');
  useEffect(() => { setValue(''); }, [label]);
  const schema = z.string().min(1);
  return { value, schema };
}
