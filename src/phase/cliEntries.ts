/**
 * Which audited files are CLI entry points by declaration: the files a
 * package.json `bin` names. The manifests are read here, in the producer
 * layer, so the harness-tampering rule judges plain data and touches no disk.
 */

import path from 'node:path';
import { readFileSync } from 'node:fs';
import { nearestPackageJson } from '../utils/installedPackage.js';

/** The absolute paths one manifest's `bin` names; an unreadable manifest names none. */
function binTargetsOf(manifest: string): ReadonlySet<string> {
  const targets = new Set<string>();
  try {
    const bin = (JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: unknown }).bin;
    const values = typeof bin === 'string' ? [bin] : bin && typeof bin === 'object' ? Object.values(bin) : [];
    for (const v of values) if (typeof v === 'string') targets.add(path.resolve(path.dirname(manifest), v));
  } catch {
    // an unreadable manifest names no bin
  }
  return targets;
}

/**
 * The files, among `files`, that the nearest package.json's `bin` names.
 * @param files - Files as the facts name them (absolute, or relative to `projectRoot`).
 * @param projectRoot - The audited project's root.
 * @returns The subset of `files` (in their given form) that are declared CLI entries.
 */
export function declaredCliEntries(files: Iterable<string>, projectRoot: string): string[] {
  const byManifest = new Map<string, ReadonlySet<string>>();
  const out = new Set<string>();
  for (const file of files) {
    const abs = path.resolve(projectRoot, file);
    const manifest = nearestPackageJson(path.dirname(abs));
    if (!manifest) continue;
    let targets = byManifest.get(manifest);
    if (!targets) {
      targets = binTargetsOf(manifest);
      byManifest.set(manifest, targets);
    }
    if (targets.has(abs)) out.add(file);
  }
  return [...out];
}
