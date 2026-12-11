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
  /** One host fact, in `seq` order, never twice. */
  readonly fact?: (fact: FeedFact) => void;
  /** Facts were missed and will not be replayed: read every held snapshot again. */
  readonly gap?: () => void;
}

type FeedSource = Pick<EventSource, "addEventListener" | "close"> & {
  onerror: ((event: Event) => unknown) | null;
};

/** Retry `attempt` (from 1) waits 1 s doubled each time up to 30 s, drawn from the upper half. */
const retryDelayMs = (attempt: number) => {
  const full = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return full / 2 + Math.random() * (full / 2);
};

/**
 * The tab's one `/feed` stream (ADR 0067, Contract 3). The host speaks HTTP/1.1, so a browser gives
 * the whole origin six sockets: every subscriber shares this stream, it is open only while someone
 * listens, and a hidden page releases it. The client keeps the last `seq` it saw and every
 * (re)connect resumes after it, so closing the stream loses nothing the host still holds.
 */
interface FeedAddress {
  readonly location: { readonly search: string };
  subscribe(listener: () => void): () => void;
}

export class FeedClient {
  private readonly subscribers = new Set<FeedSubscriber>();
  private source?: FeedSource;
  private retry?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private cursor: number | null = null;
  /** No stream has opened yet and one could not: what subscribers read meanwhile may predate it. */
  private blind = false;
  private settle?: () => void;
  private settled?: Promise<void>;
  private unwatch?: () => void;
  private address?: FeedAddress;
  private unbindAddress?: () => void;

  constructor(
    private readonly connect: (after: number | null) => FeedSource = (after) =>
      // The one stream opener beside PeReadings (oxlint-boundaries.js), until Step B deletes that one.
      new EventSource(runtimeStreamUrl(after === null ? FEED_PATH : `${FEED_PATH}?after=${after}`)),
    private readonly delay: (attempt: number) => number = retryDelayMs,
  ) {}

  /** The last `seq` this tab has seen, or null before the first stream opens. */
  get seq(): number | null {
    return this.cursor;
  }

  /**
   * Settles once the stream is live or could not open. A snapshot read after it is never older than
   * the stream's start; a subscriber that read while the stream could not open hears `gap` when it does.
   */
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

  /** Re-evaluate whether the current URL allows a live stream (leaving or entering `?fixture=`). */
  syncLocation() {
    if (!this.subscribers.size) return;
    if (this.fixtureActive()) {
      this.release();
      this.unseen();
      return;
    }
    this.open();
  }

  /** Re-evaluate fixture mode whenever client-side router navigation changes the URL. */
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
    const cursorOf = (event: Event) =>
      feedCursorSchema.parse(JSON.parse((event as MessageEvent<string>).data)).seq;
    source.addEventListener("ping", (event) => this.live(cursorOf(event), false));
    source.addEventListener("gap", (event) => this.live(cursorOf(event), true));
    source.addEventListener("fact", (event) => {
      const fact = feedFactSchema.parse(JSON.parse((event as MessageEvent<string>).data));
      if (this.cursor !== null && fact.seq <= this.cursor) return;
      this.cursor = fact.seq;
      for (const subscriber of this.subscribers) subscriber.fact?.(fact);
    });
    // A browser's own retry was seen never to fire after a host restart: close and reconnect here.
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

  /** The stream is live at `seq`. `missed`: the host no longer holds what came before it. */
  private live(seq: number, missed: boolean) {
    this.attempts = 0;
    const gap = missed || this.blind;
    this.blind = false;
    this.cursor = Math.max(seq, missed ? 0 : (this.cursor ?? 0));
    this.settle?.();
    if (gap) for (const subscriber of this.subscribers) subscriber.gap?.();
  }

  /** No stream is open: before the first cursor that leaves subscribers unable to resume. */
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

/** This tab's feed. */
export const feed = new FeedClient();
