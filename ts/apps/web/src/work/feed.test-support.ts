import type { FeedEvent } from "@pe/host-contracts/agent";
import { FeedClient } from "./feed-client";

/** One fake `/feed` connection: what the client asked to resume after, and the frames a test sends. */
class FakeFeedSource {
  onerror: ((event: Event) => unknown) | null = null;
  closed = false;
  private readonly listeners = new Map<string, (event: Event) => void>();
  constructor(readonly after: number | null) {}
  addEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.set(type, listener);
  }
  close() {
    this.closed = true;
  }
  private send(type: string, data: unknown) {
    this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
  ping(seq: number) {
    this.send("ping", { seq });
  }
  gap(seq: number) {
    this.send("gap", { seq });
  }
  fact(seq: number, event: FeedEvent) {
    this.send("fact", { seq, event });
  }
  fail() {
    this.onerror?.(new Event("error"));
  }
}

/** A FeedClient over fake connections; `source` is the connection now open. */
export function fakeFeed(delay: (attempt: number) => number = () => 0) {
  const sources: FakeFeedSource[] = [];
  const feed = new FeedClient((after) => {
    const source = new FakeFeedSource(after);
    sources.push(source);
    return source as never;
  }, delay);
  return {
    feed,
    sources,
    get source() {
      return sources.at(-1)!;
    },
  };
}
