import type { HostRead } from "@pe/host-contracts/agent/route";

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
