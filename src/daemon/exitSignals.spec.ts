import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { followAuditsWithExitSignals } from './main.js';

/** Records which signal listeners are installed, without touching the real process. */
function fakeProcess() {
  const installed = new Map<string, Set<() => void>>();
  return {
    installed: (signal: string) => installed.get(signal)?.size ?? 0,
    on(signal: string, fn: () => void) {
      if (!installed.has(signal)) installed.set(signal, new Set());
      installed.get(signal)!.add(fn);
      return this;
    },
    off(signal: string, fn: () => void) {
      installed.get(signal)?.delete(fn);
      return this;
    },
  };
}

describe('exit signals follow audits', () => {
  const handlers = { SIGINT: () => {}, SIGTERM: () => {} };

  it('leaves SIGTERM at its OS default until the first audit finishes', () => {
    const core = new EventEmitter();
    const proc = fakeProcess();
    followAuditsWithExitSignals(core, handlers, proc as never);
    expect(proc.installed('SIGTERM')).toBe(0);
    core.emit('state', { status: 'indexing' });
    expect(proc.installed('SIGTERM')).toBe(0);
    core.emit('state', { status: 'ready' });
    expect(proc.installed('SIGTERM')).toBe(1);
    expect(proc.installed('SIGINT')).toBe(1);
  });

  it('removes the graceful handlers during a re-audit and restores them after', () => {
    const core = new EventEmitter();
    const proc = fakeProcess();
    followAuditsWithExitSignals(core, handlers, proc as never);
    core.emit('state', { status: 'ready' });
    core.emit('state', { status: 'reindexing' });
    expect(proc.installed('SIGTERM')).toBe(0);
    core.emit('state', { status: 'ready' });
    core.emit('state', { status: 'ready' });
    expect(proc.installed('SIGTERM')).toBe(1);
  });
});
