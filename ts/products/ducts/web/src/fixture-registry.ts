import type { HostRead } from "@pe/host-contracts/agent/route";

/** Payloads load only when a fixture is requested; concurrent reads share the import. */
export function lazyFixtures<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => (pending ??= load());
}

export const withReadFixtures = <R extends { key: string }>(read: R, source: HostRead) => ({
  ...source,
  ...read,
  fixtures: source.fixtures,
  source: source.source,
});
