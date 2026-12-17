#!/usr/bin/env node
/**
 * check-mcp-registry.mjs — is the official MCP registry entry behind server.json?
 *
 * Each release bumps server.json, but the registry entry is only updated when
 * `mcp-publisher publish` is run by hand (it needs Ben's GitHub login, so no
 * script here ever runs it). Nothing used to say when that step was missed: the
 * entry once sat at 5.0.2 for five releases while MCP clients discovering
 * servers through the registry were offered it.
 *
 * This is an advisory, never a gate: verify:close prints it after the gate
 * summary and it never changes the exit code. A network failure is reported as
 * "could not check", never as a pass.
 *
 * Usage (from app/): node scripts/check-mcp-registry.mjs
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const REGISTRY = 'https://registry.modelcontextprotocol.io/v0/servers';

/**
 * Compare dotted numeric versions.
 *
 * @param {string} a The first version.
 * @param {string} b The second version.
 * @returns {number} Negative when a < b, positive when a > b, 0 when equal.
 */
export function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The advisory line for a registry lookup outcome.
 *
 * @param {string} local server.json's version.
 * @param {{ version: string } | { error: string }} registry The registry's latest entry, or why it could not be read.
 * @returns {{ level: 'ok' | 'warn', message: string }}
 */
export function registryAdvisory(local, registry) {
  if ('error' in registry) {
    return { level: 'warn', message: `MCP registry version could not be checked (${registry.error}); server.json is ${local}.` };
  }
  if (compareVersions(registry.version, local) < 0) {
    return {
      level: 'warn',
      message:
        `MCP registry is behind: registry latest ${registry.version}, server.json ${local}. ` +
        'Once npm serves this version, run `mcp-publisher publish` to update the registry entry.',
    };
  }
  return { level: 'ok', message: `MCP registry latest ${registry.version} matches server.json ${local}.` };
}

/**
 * Fetch the registry's latest entry for a server name.
 *
 * @param {string} name The server's registry name (server.json `name`).
 * @param {{ timeoutMs?: number, fetchImpl?: typeof fetch }} [options] Timeout and fetch override (tests).
 * @returns {Promise<{ version: string } | { error: string }>} The latest entry, or why it could not be read.
 */
export async function fetchRegistryLatest(name, { timeoutMs = 10_000, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`${REGISTRY}/${encodeURIComponent(name)}/versions/latest`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const body = await res.json();
    const version = body?.server?.version;
    return typeof version === 'string' ? { version } : { error: 'response has no server.version' };
  } catch (err) {
    return { error: err?.name === 'TimeoutError' ? `timed out after ${timeoutMs} ms` : String(err?.message ?? err) };
  }
}

/** Read server.json, look the entry up, return the advisory. */
export async function checkMcpRegistry(appRoot) {
  const server = JSON.parse(readFileSync(path.join(appRoot, 'server.json'), 'utf8'));
  return registryAdvisory(server.version, await fetchRegistryLatest(server.name));
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  const appRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { level, message } = await checkMcpRegistry(appRoot);
  console.log(`${level === 'warn' ? '⚠ ' : ''}${message}`);
}
