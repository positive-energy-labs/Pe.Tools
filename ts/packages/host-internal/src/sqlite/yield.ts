import { Effect } from "effect";

/**
 * Yield one `setImmediate` turn so back-to-back synchronous `node:sqlite` writes
 * never starve timers, HTTP/WS handlers, or other event-loop callbacks.
 */
export const yieldEventLoop = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

/**
 * Effect wrapper over {@link yieldEventLoop}.
 * Cannot reject: `setImmediate` always invokes its callback.
 */
export const yieldEventLoopEffect: Effect.Effect<void> = Effect.promise(yieldEventLoop);
