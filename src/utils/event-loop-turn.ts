// Not the global, which may be a fake one while this module loads.
import { setImmediate } from "node:timers";

/** The longest a run keeps timers, signals and requests waiting while it only makes synchronous calls. */
const MAX_HOLD_MS = 10;

// Taken when the module loads, so that fake timers cannot stop the clock later.
const now = performance.now.bind(performance);

let lastTurn = now();
let pendingTurn: Promise<void> | undefined;

/**
 * To be awaited by an `async` function that does its work with synchronous
 * calls. Awaiting such functions one after another never lets the event loop
 * turn, so a `generate` would hold up everything else in its process for
 * seconds: the MCP server's other requests, Ctrl+C in watch mode, or the
 * program that calls the API. This gives the loop a turn when the last one is
 * more than {@link MAX_HOLD_MS} ago, and is `undefined` otherwise, which costs
 * next to nothing.
 */
export function eventLoopTurnIfDue(): Promise<void> | undefined {
  if (pendingTurn === undefined && now() - lastTurn >= MAX_HOLD_MS) {
    pendingTurn = new Promise((resolve) => {
      setImmediate(() => {
        lastTurn = now();
        pendingTurn = undefined;
        resolve();
      });
    });
  }
  return pendingTurn;
}
