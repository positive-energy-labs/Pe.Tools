import {
  FEED_PATH,
  feedCursorSchema,
  feedFactSchema,
  type FeedFact,
} from "@pe/host-contracts/agent";
import { runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
import { browserHasDocument, browserHasWindow } from "@pe/web-kernel/shell/browser-address";
import { currentFixture, fixtureName } from "@pe/web-kernel/shell/fixture-name";

export interface FeedSubscriber {
  readonly fact?: (fact: FeedFact) => void;
  readonly gap?: () => void;
}

type FeedSource = Pick<EventSource, "addEventListener" | "close"> & {
  onerror: ((event: Event) => unknown) | null;
};

interface FeedAddress {
  readonly location: { readonly search: string };
  subscribe(listener: () => void): () => void;
}

const retryDelayMs = (attempt: number) => {
  const full = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return full / 2 + Math.random() * (full / 2);
};

const eventData = (event: Event): string =>
  "data" in event && typeof event.data === "string" ? event.data : "";

export class FeedClient {
  private readonly subscribers = new Set<FeedSubscriber>();
  private source?: FeedSource;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private cursor: number | null = null;
  private blind = false;
  private settle?: () => void;
  private settled?: Promise<void>;
  private unwatch?: () => void;
  private address?: FeedAddress;
  private unbindAddress?: () => void;

  constructor(
    private readonly connect: (after: number | null) => FeedSource = (after) =>
      new EventSource(runtimeStreamUrl(after === null ? FEED_PATH : `${FEED_PATH}?after=${after}`)),
    private readonly delay: (attempt: number) => number = retryDelayMs,
  ) {}

  get seq(): number | null {
    return this.cursor;
  }

  ready(): Promise<void> {
    if (this.cursor !== null || this.blind || this.fixtureActive()) return Promise.resolve();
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

  syncLocation() {
    if (!this.subscribers.size) return;
    if (this.fixtureActive()) {
      this.release();
      this.unseen();
      return;
    }
    this.open();
  }

  bindAddress(history: FeedAddress): () => void {
    this.unbindAddress?.();
    this.address = history;
    const stop = history.subscribe(() => this.syncLocation());
    const unbind = () => {
      stop();
      if (this.address === history) this.address = undefined;
      if (this.unbindAddress === unbind) this.unbindAddress = undefined;
    };
    this.unbindAddress = unbind;
    return unbind;
  }

  private fixtureActive(): boolean {
    if (this.address)
      return (
        fixtureName(Object.fromEntries(new URLSearchParams(this.address.location.search))) !== null
      );
    return currentFixture() !== null;
  }

  private open() {
    if (this.source || this.retry || !this.subscribers.size) return;
    if (this.fixtureActive()) return this.unseen();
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
    const onLocation = () => this.syncLocation();
    document.addEventListener("visibilitychange", onVisibility);
    const hasWindowEvents = browserHasWindow() && typeof window.addEventListener === "function";
    if (hasWindowEvents) window.addEventListener("popstate", onLocation);
    this.unwatch = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (hasWindowEvents && typeof window.removeEventListener === "function")
        window.removeEventListener("popstate", onLocation);
    };
  }
}

export const feed = new FeedClient();
