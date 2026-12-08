import { browserHasDocument, browserHasWindow } from "@pe/web-kernel/shell/browser-address";
import { resourceReadingSchema } from "@pe/mcps/product-contracts";
import { currentFixture } from "@pe/web-kernel/shell/fixture-name";
import { peRouteUrl } from "@pe/agent-contracts/pe-api";
import { hostFetch, requestHostReload, runtimeStreamUrl } from "@pe/web-kernel/host/runtime";
/**
 * The wire. One EventSource per tab: SSE frames, fences, reconnect backoff. The host speaks
 * HTTP/1.1, so a browser gives the whole origin 6 sockets across every tab and every page held in
 * the back/forward cache; a second long-lived stream starves ordinary requests (2026-11-11). Every
 * push therefore is a Reading kind on this stream, and a page that is hidden releases its socket.
 *
 * This module is a transport only. Host resource snapshots and typed Values own their lifecycle; this module carries frames only. A write is
 * not a Reading: it is a plain async call whose success calls `dirty(request)`, which reacquires
 * that subject's snapshot from the host.
 */
import {
  READING_MAX_FRAME_BYTES,
  READING_MAX_KEYS,
  readingFrameSchema,
  readingKey,
  type ReadingFrame,
  type ReadingRequest,
  actionReceiptSchema,
} from "@pe/agent-contracts";
import { bindActionObserver } from "../../../../packages/mcps/src/shared/action-client";
import { useEffect, useRef } from "react";
import { reportFault } from "#/host/diagnostics";
import { resolveWorkbenchConfig } from "#/workbench/config.ts";
import { deepEqual } from "@tanstack/react-router";
import { applyShellTransfer } from "@pe/runtime/resource-stream";
import {
  shellTransferSchema,
  type ShellCut,
} from "../../../../packages/agent-contracts/src/shell-state.ts";
/* -- The one wire ------------------------------------------------------------------------- */

type Frame = (ReadingFrame & { stale?: boolean }) | { kind: "stale"; key: string };
type Source = Pick<EventSource, "onopen" | "onmessage" | "onerror" | "close">;

/** How long a fresh connection may stay silent with keys unanswered; past it the connection is dead. */
export const READING_DEADLINE_MS = 30_000;
/** A visible tab should be able to re-admit its readings as soon as its host is back. */
const VISIBLE_RECONNECT_CEILING_MS = 2_000;
/**
 * The one retry rule for a host that does not answer: retry `attempt` (from 1) waits `baseMs`
 * doubled each time up to the ceiling, drawn from the upper half so tabs do not retry in step.
 */
const retryDelayMs = (
  attempt: number,
  baseMs = 1000,
  ceilingMs = 30_000,
  random: () => number = Math.random,
) => {
  const full = Math.min(ceilingMs, baseMs * 2 ** (attempt - 1));
  return full / 2 + random() * (full / 2);
};

/** One browser connection. This map owns subscriptions and retained evidence, never owner truth. */
class PeReadings {
  private readonly entries = new Map<
    string,
    {
      request: ReadingRequest;
      listeners: Set<(frame: Frame) => void>;
      latest?: ReadingFrame;
      stale: boolean;
    }
  >();
  // Keep 64 inactive subjects: several dozen recent revisits; mounted readings live in entries.
  private readonly retainedLimit = 64;
  private readonly retained = new Map<string, ReadingFrame>();
  private source?: Source;
  private connection = "";
  private sent = new Map<string, ReadingRequest>();
  private updating = false;
  private admission?: AbortController;
  private readonly renew = new Set<string>();
  /** A replacement cannot retire the active stream until it has opened. */
  private opening?: Source;
  private generation = 0;
  private observationEpoch = 0;
  private scheduled = false;
  private pendingFenced = false;
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;
  /** A stream opened since the last loss: its loss is one fault, its reconnect attempts are not. */
  private opened = false;
  /** Reconnects since the last fresh frame; the next delay is 1 s doubled this many times. */
  private attempts = 0;
  /** Detect a silent opening or admitted stream, never an in-flight initial subscription. */
  private watchdog?: ReturnType<typeof setTimeout>;
  private watchSilence?: () => void;
  /** A connection fault happened; the next open tells every resync listener to re-read. */
  private faulted = false;
  private readonly resyncs = new Set<() => void>();
  private unwatchWake?: () => void;
  /** No socket is held while the document is hidden or parked in the back/forward cache. */
  private hidden = false;
  private readonly pending = new Map<string, Frame[]>();
  private cancelDelivery?: () => void;

  constructor(
    private readonly url: () => string,
    // The one place the web opens a long-lived stream; a repo guard counts it by call site.
    private readonly connect: (url: string) => Source = (url) =>
      new EventSource(runtimeStreamUrl(url)),
    private readonly batch: (deliver: () => void) => () => void = (deliver) => {
      // Transport progress must not depend on a paint: a visible tab can become occluded
      // after scheduling, leaving an rAF (and all later frames) stranded indefinitely.
      const timer = setTimeout(deliver, 0);
      return () => clearTimeout(timer);
    },
    private readonly update: (
      connection: string,
      add: ReadingRequest[],
      remove: string[],
      signal: AbortSignal,
    ) => Promise<void> = async (connection, add, remove, signal) => {
      const url = new URL(
        peRouteUrl("resources.subscriptions", {}, resolveWorkbenchConfig().origin),
      );
      url.searchParams.set("connection", connection);
      const response = await hostFetch(url.href, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ add, remove }),
        signal,
      });
      if (!response.ok) throw Error(`Reading subscriptions: ${response.status}`);
    },
  ) {}

  /** Retire this owner's transport. Idempotent, and one-way: no further request is ever issued. */
  close() {
    this.closed = true;
    this.admission?.abort();
    this.watchSilence = undefined;
    this.cancelDelivery?.();
    this.cancelDelivery = undefined;
    this.pending.clear();
    this.generation++;
    this.scheduled = false;
    this.pendingFenced = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    clearTimeout(this.watchdog);
    this.source?.close();
    this.source = undefined;
    this.opening?.close();
    this.opening = undefined;
    this.entries.clear();
    this.renew.clear();
    this.retained.clear();
    this.resyncs.clear();
    this.unwatchWake?.();
    this.unwatchWake = undefined;
  }

  /**
   * State this owner does not carry (a thread's body, read over RPC) follows its liveness: the
   * listener runs when the connection reopens after a connection fault or a hidden page, and
   * re-reads its own state from the host. One owner decides when the world is suspect.
   */
  onResync(listener: () => void): () => void {
    this.resyncs.add(listener);
    return () => void this.resyncs.delete(listener);
  }

  /**
   * The stream lost contact with its host:
   * fence every key, reconnect now, and have every follower re-read. Coalesced per tick, so a
   * burst of recovery signals is one reconnect.
   */
  resync() {
    if (this.closed) return;
    this.faulted = true;
    this.attempts = 0;
    if (this.entries.size === 0) return this.recovered();
    this.schedule(true);
  }

  private recovered() {
    if (!this.faulted) return;
    this.faulted = false;
    for (const listener of this.resyncs) listener();
  }

  /** The stream failed or went silent: one fault per outage, then reconnect with backoff. */
  private fault() {
    if (this.closed) return;
    if (this.opened) reportFault({ code: "stream.failed", streamKind: "readings" });
    this.opened = false;
    this.faulted = true;
    this.lose();
  }

  private watchWake() {
    if (this.unwatchWake || !browserHasDocument()) return;
    let offline = false;
    const lostNetwork = () => {
      offline = true;
    };
    const online = () => {
      if (offline || this.faulted) {
        offline = false;
        this.resync();
      }
    };
    // A background tab and a cached page both hold one of the origin's six HTTP/1.1 sockets.
    // Release it while hidden so visible tabs can acquire the host. Reacquire the readings on show.
    const hide = () => {
      if (this.hidden) return;
      this.hidden = true;
      this.admission?.abort();
      clearTimeout(this.retry);
      this.retry = undefined;
      clearTimeout(this.watchdog);
      this.cancelDelivery?.();
      this.cancelDelivery = undefined;
      this.pending.clear();
      this.generation++;
      this.source?.close();
      this.source = undefined;
      this.opening?.close();
      this.opening = undefined;
      this.opened = false;
      this.fence();
    };
    const show = () => {
      if (!this.hidden) return;
      this.hidden = false;
      this.faulted = true;
      this.attempts = 0;
      this.schedule(false);
    };
    let departed = false;
    const updateVisibility = () => {
      if (departed || document.visibilityState === "hidden") hide();
      else show();
    };
    const pageHide = () => {
      departed = true;
      updateVisibility();
    };
    const pageShow = () => {
      departed = false;
      updateVisibility();
    };
    this.hidden = document.visibilityState === "hidden";
    window.addEventListener("offline", lostNetwork);
    window.addEventListener("online", online);
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    document.addEventListener("visibilitychange", updateVisibility);
    this.unwatchWake = () => {
      window.removeEventListener("offline", lostNetwork);
      window.removeEventListener("online", online);
      window.removeEventListener("pagehide", pageHide);
      window.removeEventListener("pageshow", pageShow);
      document.removeEventListener("visibilitychange", updateVisibility);
    };
  }

  subscribe(raw: ReadingRequest, listener: (frame: Frame) => void): () => void {
    if (this.closed) throw Error("This Pe reading owner is retired");
    const request = resourceReadingSchema.parse(raw);
    if (currentFixture() !== null) {
      listener({
        kind: "failure",
        key: readingKey(request),
        error: "Fixture lane: use the graph seed reading",
      });
      return () => {};
    }
    const key = readingKey(request);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { request, listeners: new Set(), latest: this.retained.get(key), stale: true };
      this.retained.delete(key);
      this.entries.set(key, entry);
      this.schedule(false);
    }
    const found = entry;
    found.listeners.add(listener);
    if (found.latest) listener({ ...found.latest, stale: found.stale });
    if (found.stale) listener({ kind: "stale", key });
    return () => {
      found.listeners.delete(listener);
      if (found.listeners.size === 0 && this.entries.get(key) === found) {
        if (found.latest) {
          this.retained.delete(key);
          this.retained.set(key, found.latest);
          if (this.retained.size > this.retainedLimit)
            this.retained.delete(this.retained.keys().next().value!);
        }
        this.entries.delete(key);
        this.pending.delete(key);
        this.schedule(false);
      }
    };
  }

  /** Writes fence the connection. Receipt-window loss renews only that subject: it is not
   * evidence that Work changed. A gap diagnoses loss; the replacement snapshot restores it. */
  dirty(request: ReadingRequest, scope: "connection" | "subject" = "connection") {
    const key = readingKey(request),
      entry = this.entries.get(key);
    if (!entry) return;
    if (scope === "connection") return this.schedule();
    this.pending.delete(key);
    this.renew.add(key);
    entry.stale = true;
    for (const accept of entry.listeners) accept({ kind: "stale", key });
    this.schedule(false);
  }

  /** Invalidation revokes evidence, not the live command channel. Only the replacement may
   * acquire evidence again; queued and later snapshots from the old stream cannot do so. */
  private fence() {
    this.observationEpoch++;
    for (const [key, frames] of this.pending) {
      const events = frames.filter((frame) => frame.kind === "event" || frame.kind === "gap");
      if (events.length) this.pending.set(key, events);
      else this.pending.delete(key);
    }
    if (this.pending.size === 0) {
      this.cancelDelivery?.();
      this.cancelDelivery = undefined;
    }
    for (const [key, entry] of this.entries) {
      entry.stale = true;
      for (const accept of entry.listeners) accept({ kind: "stale", key });
    }
  }

  private lose() {
    this.admission?.abort();
    this.cancelDelivery?.();
    this.cancelDelivery = undefined;
    this.pending.clear();
    this.generation++;
    clearTimeout(this.watchdog);
    this.source?.close();
    this.source = undefined;
    this.opening?.close();
    this.opening = undefined;
    this.fence();
    this.retry = setTimeout(
      () => {
        this.retry = undefined;
        this.open();
      },
      retryDelayMs(++this.attempts, 1000, VISIBLE_RECONNECT_CEILING_MS),
    );
  }

  /**
   * A topology change (a key joined or left) swaps the stream without fencing: subscribed keys
   * keep their evidence and never see `stale`, so the lamp cannot flicker on every mount. Only an
   * explicit invalidation (`dirty`) fences, because stale evidence must not survive a write.
   */
  private schedule(fenceNow = true) {
    if (this.closed) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    // `subscribe` can be reached while React evaluates a new aggregate atom. Defer the reconnect
    // so it cannot update another render synchronously.
    if (fenceNow && !this.pendingFenced) {
      this.fence();
      this.pendingFenced = true;
    }
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      clearTimeout(this.retry);
      this.retry = undefined;
      const fenced = this.pendingFenced;
      this.pendingFenced = false;
      if (!fenced && (this.source || this.opening)) void this.syncSubscriptions();
      else this.open();
    });
  }

  private async syncSubscriptions() {
    if (this.updating || !this.source || this.opening || this.closed) return;
    this.updating = true;
    const connection = this.connection;
    const generation = this.generation;
    try {
      while (!this.closed && this.connection === connection && this.generation === generation) {
        // A remount creates a stale owner even when its key never left the host subscription.
        // Renew that owner's acquisition instead of waiting for an unrelated host edit.
        const remove = [...this.sent]
          .filter(
            ([key, request]) => this.entries.get(key)?.request !== request || this.renew.has(key),
          )
          .map(([key]) => key)
          .slice(0, READING_MAX_KEYS);
        const add = [...this.entries]
          .filter(([key]) => !this.sent.has(key))
          .slice(0, READING_MAX_KEYS);
        if (remove.length || add.length) {
          const initial = this.sent.size === 0;
          for (const [key] of add) this.renew.delete(key);
          // Subscription admission remains authoritative: failure still fences the live wire.
          const admission = new AbortController();
          this.admission = admission;
          let deadline!: ReturnType<typeof setTimeout>;
          const expired = new Promise<never>((_resolve, reject) => {
            admission.signal.addEventListener("abort", () => reject(admission.signal.reason), {
              once: true,
            });
            deadline = setTimeout(
              () => admission.abort(Error("Reading subscription admission timed out")),
              READING_DEADLINE_MS,
            );
          });
          try {
            await Promise.race([
              this.update(
                connection,
                add.map(([, entry]) => entry.request),
                remove,
                admission.signal,
              ),
              expired,
            ]);
          } finally {
            clearTimeout(deadline);
            if (this.admission === admission) this.admission = undefined;
          }
          if (this.closed || this.connection !== connection || this.generation !== generation)
            break;
          for (const key of remove) this.sent.delete(key);
          for (const [key, entry] of add) this.sent.set(key, entry.request);
          if (initial && this.sent.size) this.watchSilence?.();
          continue;
        }
        break;
      }
    } catch {
      if (!this.closed && this.connection === connection && this.generation === generation)
        this.fault();
    } finally {
      this.updating = false;
      if (!this.closed && (this.connection !== connection || this.generation !== generation))
        void this.syncSubscriptions();
    }
  }

  private open() {
    // Prerender and SSR have no window and no EventSource; the client subscribes again on hydration.
    if (!browserHasWindow() || this.closed) return;
    if (this.entries.size === 0) {
      this.source?.close();
      this.source = undefined;
      this.opening?.close();
      this.opening = undefined;
      clearTimeout(this.watchdog);
      // A hidden page keeps its watch, or nothing would hear it show again.
      if (!this.hidden) {
        this.unwatchWake?.();
        this.unwatchWake = undefined;
      }
      return;
    }
    this.watchWake();
    if (this.hidden) return;
    const generation = this.generation;
    const observationEpoch = this.observationEpoch;
    const url = new URL(this.url());
    url.searchParams.delete("keys");
    this.admission?.abort();
    this.connection = crypto.randomUUID();
    url.searchParams.set("connection", this.connection);
    this.sent = new Map();
    // Topology changes can overtake a still-opening replacement. Retire that candidate, not the
    // active stream: commands remain live while the newest connection acquires its keys.
    this.opening?.close();
    const source = this.connect(url.toString());
    this.opening = source;
    const current = () =>
      this.generation === generation && (this.source === source || this.opening === source);
    // The watchdog judges the wire, not each owner's speed. A stream that has delivered any frame
    // since it opened is alive; a key still unanswered is slow (Revit runs one op at a time, so a
    // 60 s native read starves every Revit-backed reading behind it). Faulting then fenced healthy
    // keys, withdrew a capture's document, aborted the capture and re-asked it every 31 s
    // (2026-10-31). Admission must complete before silence can indict the stream: a queued
    // initial POST has installed no keys, so closing its stream only makes that POST return 409.
    let heard = false;
    clearTimeout(this.watchdog);
    this.watchSilence = () => {
      if (!current() || heard) return;
      clearTimeout(this.watchdog);
      this.watchdog = setTimeout(() => {
        if (current() && !heard && [...this.entries.values()].some((entry) => entry.stale))
          this.fault();
      }, READING_DEADLINE_MS);
    };
    this.watchSilence();
    source.onopen = () => {
      if (!current() || this.opening !== source) return;
      clearTimeout(this.watchdog);
      this.source?.close();
      this.source = source;
      this.opening = undefined;
      this.opened = true;
      this.recovered();
      void this.syncSubscriptions();
    };
    const lost = () => {
      if (!current()) return;
      this.fault();
    };
    source.onerror = lost;
    // Socket open proves no reading fresh. Each key must receive its owner acquisition.
    source.onmessage = (event) => {
      if (!current() || (this.source !== undefined && this.source !== source)) return;
      heard = true;
      try {
        if (new TextEncoder().encode(event.data as string).byteLength > READING_MAX_FRAME_BYTES)
          throw Error("Reading frame exceeds limit");
        const frame = readingFrameSchema.parse(JSON.parse(event.data as string));
        if (
          (frame.kind === "snapshot" || frame.kind === "failure") &&
          observationEpoch !== this.observationEpoch
        )
          return;
        const entry = this.entries.get(frame.key);
        if (!entry) return;
        if (this.renew.has(frame.key)) return;
        const frames = this.pending.get(frame.key) ?? [];
        if (frame.key === shellKey && frames.length >= 32) {
          this.dirty(shellRequest, "subject");
          return;
        }
        if (entry.request.kind === "agent-session" && frames.length >= 16) {
          this.dirty(entry.request, "subject");
          return;
        }
        // Keep log/gap order; consecutive state snapshots need only publish their final value.
        if (
          frame.kind === "snapshot" &&
          frame.key !== shellKey &&
          frames.at(-1)?.kind === "snapshot"
        )
          frames[frames.length - 1] = frame;
        else frames.push(frame);
        this.pending.set(frame.key, frames);
        if (!this.cancelDelivery) {
          let delivered = false;
          const cancel = this.batch(() => {
            delivered = true;
            this.cancelDelivery = undefined;
            const pending = [...this.pending];
            this.pending.clear();
            for (const [key, frames] of pending) {
              const entry = this.entries.get(key);
              if (!entry) continue;
              for (let frame of frames) {
                if (frame.kind === "gap") entry.stale = true;
                if (frame.kind === "snapshot" || frame.kind === "failure") {
                  const identical = deepEqual(entry.latest, frame, { ignoreUndefined: false });
                  const unchanged = !entry.stale && identical;
                  // A new stream must confirm freshness, but identical evidence keeps its identity.
                  if (identical && entry.latest) frame = entry.latest;
                  entry.latest = frame;
                  entry.stale = false;
                  this.attempts = 0;
                  if (unchanged) continue;
                }
                for (const accept of entry.listeners) accept(frame);
              }
            }
          });
          if (!delivered) this.cancelDelivery = cancel;
        }
      } catch {
        lost();
      }
    };
  }
}

export const peReadings = new PeReadings(() =>
  peRouteUrl("resources.stream", {}, resolveWorkbenchConfig().origin),
);

export type Readings = Pick<PeReadings, "subscribe" | "dirty">;

const shellRequest = { kind: "shell" } as const;
const shellKey = readingKey(shellRequest);
const shellSubscriptions = new WeakMap<Readings, ReturnType<typeof createShellSubscription>>();

function createShellSubscription(source: Readings) {
  let current: ReturnType<typeof applyShellTransfer> = null;
  let fresh = false;
  let release: (() => void) | undefined;
  let parseFailures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(cut: ShellCut | null, fresh: boolean) => void>();
  const publish = () => {
    for (const accept of listeners) accept(current?.cut ?? null, fresh);
  };
  return {
    read: () => (fresh ? (current?.cut ?? null) : null),
    latest: () => current?.cut ?? null,
    subscribe(accept: (cut: ShellCut | null, fresh: boolean) => void) {
      listeners.add(accept);
      if (release) accept(current?.cut ?? null, fresh);
      else
        release = source.subscribe(shellRequest, (frame) => {
          if (frame.kind === "snapshot" && !frame.stale) {
            const transfer = shellTransferSchema.safeParse(frame.value);
            if (!transfer.success) {
              if (retry !== undefined) return;
              fresh = false;
              if (++parseFailures === 1) {
                retry = setTimeout(() => {
                  retry = undefined;
                  source.dirty(shellRequest, "subject");
                }, 1_000);
              } else {
                requestHostReload();
              }
              publish();
              return;
            }
            clearTimeout(retry);
            retry = undefined;
            parseFailures = 0;
            // The stream may replay its last delta to a new listener; acquisition starts with full.
            const next =
              fresh || transfer.data.kind === "full"
                ? applyShellTransfer(current, transfer.data)
                : null;
            if (next) {
              current = next;
              fresh = true;
            } else {
              fresh = false;
              source.dirty(shellRequest, "subject");
            }
          } else {
            fresh = false;
            if (frame.kind === "gap" && parseFailures === 0) source.dirty(shellRequest, "subject");
          }
          publish();
        });
      return () => {
        listeners.delete(accept);
        if (listeners.size) return;
        clearTimeout(retry);
        retry = undefined;
        parseFailures = 0;
        release?.();
        release = undefined;
        fresh = false;
      };
    },
  };
}

export function shellReadings(source: Readings = peReadings) {
  let shell = shellSubscriptions.get(source);
  if (!shell) {
    shell = createShellSubscription(source);
    shellSubscriptions.set(source, shell);
  }
  return shell;
}

/** Accepted commands observe the same receipt owner as the rest of the page. */
export function bindActionReadings(source: Readings = peReadings): () => void {
  return bindActionObserver((id, base, accept, fail) => {
    const owner = new URL(resolveWorkbenchConfig().origin);
    const requested = new URL(base || "/", owner);
    if (requested.origin !== owner.origin || requested.pathname !== "/") {
      fail(Error("This receipt stream belongs to a different host"));
      return () => {};
    }
    return source.subscribe({ kind: "receipts", id }, (frame) => {
      if (frame.kind === "failure" && !frame.stale) fail(Error(frame.error));
      if (frame.kind !== "snapshot" || frame.stale) return;
      const rows = actionReceiptSchema.array().safeParse(frame.value);
      if (!rows.success) return fail(rows.error);
      const row = rows.data.find((candidate) => candidate.id === id);
      if (row) accept(row);
    });
  });
}
/** What a follower of the owner's liveness holds: `onResync` only. */
export type Liveness = Pick<PeReadings, "onResync">;

/**
 * A periodic call to the host (a presence beat, a view lease) under the retry rule above: it beats
 * now and every `everyMs`, measured from the send; a failed beat backs off, and the stream's recovery beats at once. The
 * beat reports its own failure; this only paces it.
 */
export function followBeat(
  beat: () => Promise<unknown>,
  everyMs: number,
  owner: Liveness = peReadings,
): () => void {
  let failures = 0;
  let stopped = false;
  let period: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  // A healthy beat is an interval from the send, never a timer chained on the answer: a slow answer
  // cannot stretch a lease past its expiry. Only a failed beat leaves the interval, for the backoff.
  const healthy = () => {
    clearTimeout(retry);
    period ??= setInterval(run, everyMs);
  };
  const run = () => {
    if (failures) clearTimeout(retry);
    else healthy();
    void beat().then(
      () => {
        failures = 0;
        if (!stopped) healthy();
      },
      () => {
        if (stopped) return;
        failures++;
        clearInterval(period);
        period = undefined;
        clearTimeout(retry);
        retry = setTimeout(run, retryDelayMs(failures + 1, everyMs));
      },
    );
  };
  const unfollow = owner.onResync(run);
  run();
  return () => {
    stopped = true;
    clearInterval(period);
    clearTimeout(retry);
    unfollow();
  };
}

/** An Action succeeded; this subject's snapshot is reacquired from the host. */
export const dirty = (request: ReadingRequest, source: Readings = peReadings) =>
  source.dirty(request);

/* -- Host events: the one push channel that is not a subject ----------------------------- */

function subscribeHostEvents<T>(listener: (event: T) => void): () => void {
  return peReadings.subscribe({ kind: "world" }, (frame) => {
    if (frame.kind === "event") listener(frame.value as T);
    else if (frame.kind === "gap" || frame.kind === "stale")
      listener({
        kind: "gap",
        atMs: Date.now(),
        sessionId: "",
        dropped: frame.kind === "gap" ? frame.dropped : null,
      } as T);
  });
}

export function useHostEvents<T>(enabled: boolean, onEvent: (event: T) => void) {
  // Overlapping streams can carry the same live command. Consumption is once per follower,
  // across callback re-subscriptions; this bounded memory never replays an old command.
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (!enabled) return;
    return subscribeHostEvents<T>((event) => {
      const command = event as { type?: unknown; commandId?: unknown } | null;
      if (
        command &&
        (command.type === "route-view-open" || command.type === "route-view-intent") &&
        typeof command.commandId === "string"
      ) {
        if (seen.current.has(command.commandId)) return;
        seen.current.add(command.commandId);
        if (seen.current.size > 64) seen.current.delete(seen.current.values().next().value!);
      }
      onEvent(event);
    });
  }, [enabled, onEvent]);
}
