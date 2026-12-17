/**
 * The MCP registry advisory (scripts/check-mcp-registry.mjs): it names a
 * registry entry that is behind server.json, never passes silently when the
 * registry cannot be reached, and never fails the run (it is not a gate).
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error — a plain .mjs script with no declaration file
import { registryAdvisory, fetchRegistryLatest, compareVersions } from '../../scripts/check-mcp-registry.mjs';
// @ts-expect-error — a plain .mjs script with no declaration file
import { GATES } from '../../scripts/verify-close.mjs';

describe('check-mcp-registry', () => {
  it('registry behind is named with both versions', () => {
    const a = registryAdvisory('5.7.0', { version: '5.6.1' });
    expect(a.level).toBe('warn');
    expect(a.message).toContain('registry latest 5.6.1');
    expect(a.message).toContain('server.json 5.7.0');
  });

  it('registry current is ok; a newer registry entry is not "behind"', () => {
    expect(registryAdvisory('5.7.0', { version: '5.7.0' }).level).toBe('ok');
    expect(registryAdvisory('5.7.0', { version: '5.10.0' }).level).toBe('ok');
    expect(compareVersions('5.10.0', '5.9.9')).toBeGreaterThan(0);
  });

  it('registry unreachable is "could not check", not a pass', async () => {
    const failing = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
    const registry = await fetchRegistryLatest('io.github.x/y', { fetchImpl: failing });
    const a = registryAdvisory('5.7.0', registry);
    expect(a.level).toBe('warn');
    expect(a.message).toContain('could not be checked');
    expect(a.message).toContain('ENOTFOUND');
  });

  it('an HTTP error is "could not check" too', async () => {
    const notFound = async () => ({ ok: false, status: 503, json: async () => ({}) });
    expect(await fetchRegistryLatest('io.github.x/y', { fetchImpl: notFound })).toEqual({ error: 'HTTP 503' });
  });

  it('is an advisory, not one of the gates', () => {
    expect(GATES.some((g: string) => /registry/i.test(g))).toBe(false);
  });
});
