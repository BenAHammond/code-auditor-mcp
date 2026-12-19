import { describe, it, expect } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { startStallWatchdog } from './stallWatchdog.js';

/** Block this thread's event loop, the way an analysis that never returns does. */
function blockFor(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // spin
  }
}

describe('stall watchdog', () => {
  it('detects a blocked event loop from its own thread', async () => {
    const dog = startStallWatchdog({ stallMs: 600, action: 'flag' });
    try {
      await dog.ready();
      blockFor(2_500);
      expect(dog.stalled()).toBe(true);
    } finally {
      await dog.stop();
    }
  });

  it('stays quiet while the event loop keeps turning', async () => {
    const dog = startStallWatchdog({ stallMs: 1_500, action: 'flag' });
    try {
      await dog.ready();
      await sleep(3_000);
      expect(dog.stalled()).toBe(false);
    } finally {
      await dog.stop();
    }
  });
});
