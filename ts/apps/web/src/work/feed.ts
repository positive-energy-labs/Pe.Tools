import {
  FEED_PATH,
  feedCursorSchema,
  feedFactSchema,
  type FeedFact,
} from "@pe/host-contracts/agent";
import { runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
import { browserHasDocument } from "@pe/web-kernel/shell/browser-address";

export interface FeedSubscriber {
  readonly fact?: (fact: FeedFact) => void;
  readonly gap?: () => void;
}

type FeedSource = Pick<EventSource, "addEventListener" | "close"> & {
  onerror: ((event: Event) => unknown) | null;
};

const retryDelayMs = (attempt: number) => {
  const full = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return full / 2 + Math.random() * (full / 2);
};

const eventData = (event: Event): string =>
  "data" in event && typeof event.data === "string" ? event.data : "";

export class FeedClient {
  private readonly connect: (after: number | null) => FeedSource;
  private readonly delay: (attempt: number) => number;
  private readonly subscribers = new Set<FeedSubscriber>();
  private source?: FeedSource;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private cursor: number | null = null;
  private blind = false;
  private settle?: () => void;
  private settled?: Promise<void>;
  private unwatch?: () => void;

  constructor(
    connect: (after: number | null) => FeedSource = (after) =>
      new EventSource(runtimeStreamUrl(after === null ? FEED_PATH : `${FEED_PATH}?after=${after}`)),
    delay: (attempt: number) => number = retryDelayMs,
  ) {
    this.connect = connect;
    this.delay = delay;
  }

  get seq(): number | null {
    return this.cursor;
  }

  ready(): Promise<void> {
    if (this.cursor !== null || this.blind) return Promise.resolve();
    return (this.settled ??= new Promise((resolve) => (this.settle = resolve)));
  }

  subscribe(subscriber: FeedSubscriber): () => void {
    this.subscribers.add(subscriber);
    this.watchEnvironment();
    this.open();
    return () => {
      this.subscribers.delete(subscriber);
      if (this.subscribers.size) return;
      this.release();
      this.unwatch?.();
      this.unwatch = undefined;
    };
  }

  private open() {
    if (this.source || this.retry || !this.subscribers.size) return;
    if (browserHasDocument() && document.visibilityState === "hidden") return this.unseen();
    const source = (this.source = this.connect(this.cursor));
    const cursorOf = (event: Event) => feedCursorSchema.parse(JSON.parse(eventData(event))).seq;
    source.addEventListener("ping", (event) => this.live(cursorOf(event), false));
    source.addEventListener("gap", (event) => this.live(cursorOf(event), true));
    source.addEventListener("fact", (event) => {
      const fact = feedFactSchema.parse(JSON.parse(eventData(event)));
      if (this.cursor !== null && fact.seq <= this.cursor) return;
      this.cursor = fact.seq;
      for (const subscriber of this.subscribers) subscriber.fact?.(fact);
    });
    source.onerror = () => {
      this.release();
      this.unseen();
      this.retry = setTimeout(
        () => {
          this.retry = undefined;
          this.open();
        },
        this.delay(++this.attempts),
      );
    };
  }

  private live(seq: number, missed: boolean) {
    this.attempts = 0;
    const gap = missed || this.blind;
    this.blind = false;
    this.cursor = Math.max(seq, missed ? 0 : (this.cursor ?? 0));
    this.settle?.();
    if (gap) for (const subscriber of this.subscribers) subscriber.gap?.();
  }

  private unseen() {
    if (this.cursor === null) this.blind = true;
    this.settle?.();
  }

  private release() {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.source?.close();
    this.source = undefined;
  }

  private watchEnvironment() {
    if (this.unwatch || !browserHasDocument()) return;
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return this.open();
      this.release();
      this.unseen();
    };
    document.addEventListener("visibilitychange", onVisibility);
    this.unwatch = () => document.removeEventListener("visibilitychange", onVisibility);
  }
}

export const feed = new FeedClient();
