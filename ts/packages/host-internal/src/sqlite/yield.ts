/**
 * Yield one `setImmediate` turn so back-to-back synchronous `node:sqlite` writes
 * never starve timers, HTTP/WS handlers, or other event-loop callbacks.
 */
export const yieldEventLoop = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
