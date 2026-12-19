/**
 * The test-runner edge that runs one Effect to a Promise, kept free of `vite-plus/test` so real-host
 * helpers (`space-host.ts`, `space-snapshot-fixtures.ts`) also boot from a plain Node script: the J8
 * browser journey seeds its state through them (`apps/host/scripts/j8-seed.ts`).
 */
import { Effect } from "effect";

/** Run one Effect to a Promise: the test-runner edge for Promise-style assertions. */
export const settle = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  // effect-edge: test-runner
  Effect.runPromise(effect);

export const settleExit = <A, E>(effect: Effect.Effect<A, E>) => settle(Effect.exit(effect));
export const settleSync = <A, E>(effect: Effect.Effect<A, E>): A =>
  // effect-edge: test-runner
  Effect.runSync(effect);
