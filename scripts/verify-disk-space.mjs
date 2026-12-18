#!/usr/bin/env node
// Fail fast when free disk space is too low for verify:close, instead of
// letting `npm pack` or test scratch hit ENOSPC and read as a broken gate.
// Spec 46 — disk hygiene: an ENOSPC mid-gate looks like a test failure until
// someone checks the actual error. This makes the next occurrence self-evident.
//
// Uses the temp filesystem (os.tmpdir()) because that is where the scratch
// dirs and npm-pack fixtures actually write, not necessarily the CWD volume.

import { statfsSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const gib = (n) => `${(n / 1024 ** 3).toFixed(2)} GiB`;

/**
 * The threshold, from `VERIFY_MIN_FREE_BYTES` (default 1 GiB).
 * @param {Record<string, string | undefined>} env
 * @returns {number}
 */
export function minFreeBytesFrom(env) {
  return Number(env.VERIFY_MIN_FREE_BYTES ?? 1 * 1024 * 1024 * 1024);
}

/**
 * Decide the gate from a free-space reading.
 * @param {{ freeBytes: number, minFreeBytes: number }} reading
 * @returns {{ ok: boolean, message: string }}
 */
export function checkDiskSpace({ freeBytes, minFreeBytes }) {
  if (freeBytes < minFreeBytes) {
    return {
      ok: false,
      message:
        `insufficient disk: ${gib(freeBytes)} free, need at least ${gib(minFreeBytes)}. ` +
        'verify:close aborted before running — free up space (e.g. pruned ~/.fcc/logs) and retry.',
    };
  }
  return { ok: true, message: `disk ok: ${gib(freeBytes)} free (need ≥ ${gib(minFreeBytes)})` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // statfsSync on the temp root; bavail is free blocks available to an
  // unprivileged user (what npm/test actually get).
  const stat = statfsSync(os.tmpdir());
  const { ok, message } = checkDiskSpace({
    freeBytes: stat.bavail * stat.bsize,
    minFreeBytes: minFreeBytesFrom(process.env),
  });
  if (!ok) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
}
