process.env.PE_LANE ??= "dev";

class DeadSource {
  close() {}
  addEventListener() {}
  removeEventListener() {}
}
(globalThis as { EventSource?: unknown }).EventSource ??= DeadSource;

if (typeof document !== "undefined")
  (await import("@testing-library/react")).configure({ asyncUtilTimeout: 5_000 });

if (typeof Element !== "undefined") Element.prototype.scrollIntoView ??= () => {};

export {};
