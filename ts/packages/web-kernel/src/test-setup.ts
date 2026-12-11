/* Web suites import apps/host modules (resource-adapters, host-ownership) whose lane resolution
 * refuses to guess: PE_LANE is the SDK-owned signal and an unset one is a launch-configuration
 * bug. Tests are a source-lane run, so name the lane here rather than weakening the throw. */
process.env.PE_LANE ??= "dev";

/* jsdom has no EventSource. The route handle subscribes readings over SSE on mount, so a suite
 * that never opens a stream still needs the constructor to exist. A suite that wants frames
 * installs its own fake before import; `??=` lets it win. */
class DeadSource {
  close() {}
  addEventListener() {}
  removeEventListener() {}
}
(globalThis as { EventSource?: unknown }).EventSource ??= DeadSource;

/* findBy and waitFor wait 1 s by default, which a busy box outlasts on the first lazy render. */
if (typeof document !== "undefined")
  (await import("@testing-library/react")).configure({ asyncUtilTimeout: 5_000 });

/* jsdom has no layout, so no scrollIntoView. A rail lane scrolls its focused control into view on
 * focus; the call has nothing to move in jsdom, but it must exist. */
if (typeof Element !== "undefined") Element.prototype.scrollIntoView ??= () => {};

// A module (it lost its imports with kit's token projection), so the top-level await above is legal.
export {};
