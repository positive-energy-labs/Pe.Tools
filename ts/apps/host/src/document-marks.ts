/**
 * The per-document change mark, held by the host. Revit's `document-changed` event names the
 * documents that changed; this holds, per document key, when the last
 * one arrived on the host's own clock. Freshness is that mark against when the host served a
 * Reading — never a timer, never an age.
 *
 * A detached bridge marks every document its session held at the moment we went blind, and a close
 * marks the closed document: nothing can be known about a model we are not attached to, so every
 * Reading taken before that moment is changed until it is read again.
 */
import { Clock, Context, Effect, Layer, Stream } from "effect";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { Refused, RevitFleet } from "@pe/host-core";

export interface DocumentMarks {
  /** Earliest read this host can judge against its own observed change events. */
  readonly observedSince?: number;
  /** When this exact open document last changed in Revit, or null while it never has. */
  readonly changedAt: (ref: DocumentKey) => number | null;
  /** Fires whenever any mark moves, with the documents whose mark moved. */
  readonly subscribe: (listener: (changed: readonly DocumentKey[]) => void) => () => void;
  /** Resolves once every event the host has received so far is reflected in the marks; a fake has none pending. */
  readonly settled?: () => Promise<void>;
}

const STALE_READ = "This read is no longer verified against Revit; read again, then apply.";

/** An apply rests on the read taken at `takenAt`; a later mark on its document refuses it undispatched. */
export function assertFresh(marks: DocumentMarks, ref: DocumentKey, takenAt: string | null): void {
  const at = takenAt === null ? Number.NaN : Date.parse(takenAt);
  if (!Number.isFinite(at) || (marks.observedSince ?? 0) > at || (marks.changedAt(ref) ?? 0) > at)
    throw new Refused({ problem: "document.stale", status: 409, message: STALE_READ });
}

/**
 * The host's one marks holder, fed by `@pe/host-core` `RevitFleet.events`: the read feed
 * and every apply share it. Time is the layer's `Clock`; closing the layer's scope ends the
 * event fiber automatically.
 */
export class HostDocumentMarks extends Context.Service<HostDocumentMarks, DocumentMarks>()(
  "pe/DocumentMarks",
) {
  static readonly layer = Layer.effect(
    HostDocumentMarks,
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const clock = yield* Clock.Clock;
      // ponytail: one row per key ever seen by this host process; evict on a size bound if it grows.
      const marks = new Map<DocumentKey, number>();
      const openBySession = new Map<string, Set<DocumentKey>>();
      const listeners = new Set<(changed: readonly DocumentKey[]) => void>();
      let tail = Promise.resolve();
      const touch = (keys: readonly DocumentKey[], atMs: number) => {
        if (!keys.length) return;
        tail = tail.then(() => {
          for (const key of keys) {
            marks.set(key, atMs);
          }
          for (const listener of listeners) listener(keys);
        });
      };
      yield* Effect.forkScoped(
        Stream.runForEach(fleet.events, (event) =>
          Effect.sync(() => {
            const atMs = clock.currentTimeMillisUnsafe();
            if (event.type === "document-changed") {
              const set = openBySession.get(event.document.sessionId) ?? new Set<DocumentKey>();
              set.add(event.document.act.key);
              openBySession.set(event.document.sessionId, set);
              touch([event.document.act.key], atMs);
              return;
            }
            if (event.type === "session-ended") {
              const prior = openBySession.get(event.sessionId);
              openBySession.delete(event.sessionId);
              if (prior?.size) touch([...prior], atMs);
              return;
            }
            const nextBySession = new Map<string, Set<DocumentKey>>();
            for (const doc of event.roster.documents) {
              const set = nextBySession.get(doc.sessionId) ?? new Set<DocumentKey>();
              set.add(doc.act.key);
              nextBySession.set(doc.sessionId, set);
            }
            const closed: DocumentKey[] = [];
            for (const [sessionId, prevKeys] of openBySession) {
              const nextKeys = nextBySession.get(sessionId);
              for (const key of prevKeys) {
                if (!nextKeys?.has(key)) closed.push(key);
              }
            }
            openBySession.clear();
            for (const [sessionId, keys] of nextBySession) openBySession.set(sessionId, keys);
            if (closed.length) touch(closed, atMs);
          }),
        ).pipe(Effect.ignore),
      );
      return {
        observedSince: clock.currentTimeMillisUnsafe(),
        changedAt: (ref) => marks.get(ref) ?? null,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        settled: () => tail,
      };
    }),
  );
  /** Tests only: a host that observes no Revit, so nothing ever changes. Never a production fallback. */
  static readonly none = Layer.succeed(HostDocumentMarks, {
    changedAt: () => null,
    subscribe: () => () => {},
  });
}
