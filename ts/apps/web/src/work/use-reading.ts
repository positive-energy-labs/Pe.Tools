import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { FeedEvent } from "@pe/host-contracts/agent";
import { feed, type FeedClient } from "./feed-client";
import { feedSnapshot } from "./feed-snapshot";

export interface ReadingOptions {
  /** Which feed events put this reading out of date. Default: a reading invalidation naming `key`. */
  readonly matches?: (event: FeedEvent) => boolean;
  readonly feed?: FeedClient;
}

/**
 * A host reading (ADR 0067, Contract 3): fetched once per `key`, and again when the tab's feed
 * invalidates it or reports a gap. A null `key` reads nothing. The value last read stays while a
 * newer read is in flight or failed.
 */
export function useReading<T>(
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: ReadingOptions = {},
) {
  const latest = useRef({ fetcher, matches: options.matches });
  latest.current = { fetcher, matches: options.matches };
  const source = options.feed ?? feed;
  const reading = useMemo(
    () =>
      feedSnapshot<T>({
        feed: source,
        load: (signal) => latest.current.fetcher(signal),
        stale: ({ event }) =>
          latest.current.matches?.(event) ?? (event.kind === "reading" && event.key === key),
      }),
    [key, source],
  );
  useEffect(() => (key === null ? undefined : reading.start()), [key, reading]);
  const { value, error, loading } = useSyncExternalStore(reading.subscribe, reading.get);
  return { value, error, loading: key !== null && loading, refresh: reading.reload };
}
