import { describe, expect, it, vi } from "vite-plus/test";

import { eventLoopTurnIfDue } from "./event-loop-turn.js";

/** Keeps the process busy, as synchronous calls do. */
function hold(milliseconds: number): void {
  const until = performance.now() + milliseconds;
  while (performance.now() < until);
}

describe("eventLoopTurnIfDue", () => {
  it("lets timers run in a loop that only awaits functions without real waits", async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 1);
    try {
      for (let step = 0; step < 50; step += 1) {
        hold(2);
        await eventLoopTurnIfDue();
      }
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThanOrEqual(3);
  });

  it("is due once after a while, for everyone who asks meanwhile, and not right after", async () => {
    hold(15);
    const turn = eventLoopTurnIfDue();
    expect(turn).toBeInstanceOf(Promise);
    expect(eventLoopTurnIfDue()).toBe(turn);
    await turn;
    expect(eventLoopTurnIfDue()).toBeUndefined();
  });

  it("does not depend on timers that a test fakes", async () => {
    hold(15);
    vi.useFakeTimers();
    try {
      const turn = eventLoopTurnIfDue();
      expect(turn).toBeInstanceOf(Promise);
      await turn;
    } finally {
      vi.useRealTimers();
    }
  });
});
