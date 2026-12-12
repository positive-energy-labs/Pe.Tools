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
import { Clock, Context, Effect, Layer, Schema, Stream } from "effect";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { Refused, RevitFleet } from "@pe/host-core";
import type { DoorFailure } from "@pe/host-internal/request-contracts";
import { canonicalJson } from "@pe/host-internal/native-read";
import { InvalidRead } from "@pe/host-internal/read-errors";
import {
  captureSelector,
  replaySelector,
  type RecordingReader,
  type RecordingWriter,
  type SelectRecorded,
  type TakingObserver,
} from "@pe/host-internal/input-recording";

export interface DocumentMarks {
  /** Earliest read this host can judge against its own observed change events. */
  readonly observedSince?: number;
  /** When this exact open document last changed in Revit, or null while it never has. */
  readonly changedAt: (ref: DocumentKey) => number | null;
  /** Host-observed event generation; two changes in one clock millisecond remain distinct. */
  readonly generation?: (ref: DocumentKey) => number;
  /** Fires whenever any mark moves, with the documents whose mark moved. */
  readonly subscribe: (listener: (changed: readonly DocumentKey[]) => void) => () => void;
  /** Resolves once every event the host has received so far is reflected in the marks; a fake has none pending. */
  readonly settled?: () => Promise<void>;
}

/** The marks one reading consumed for one document, exactly as the holder answered them. */
interface MarkSnapshot {
  readonly generation?: number;
  readonly observedSince?: number;
  readonly changedAt: number | null;
}
const markSnapshot = Schema.Struct({
  generation: Schema.optionalKey(Schema.Number),
  observedSince: Schema.optionalKey(Schema.Number),
  changedAt: Schema.NullOr(Schema.Number),
});
const markFrame = Schema.Struct({ marks: markSnapshot, servedAt: Schema.Number });

/** The host's marks: the synchronous holder plus the one explicit boundary a recording can keep. */
export interface HostMarks extends DocumentMarks {
  /** The holder's current marks for `ref`; the capture and replay boundary for a reading's freshness. */
  readonly snapshot: (ref: DocumentKey) => Effect.Effect<MarkSnapshot, DoorFailure>;
  /**
   * The marks one served frame is compared against, with that frame's comparison time captured
   * once: the source's own `servedAt` when the frame has one, else the Clock when it is consumed.
   * Later mark updates compare against this time, never a newer one.
   */
  readonly readFrame: (
    ref: DocumentKey,
    frameKey: string,
    servedAt?: number,
  ) => Effect.Effect<MarkFrame, DoorFailure>;
}
export interface MarkFrame {
  readonly marks: MarkSnapshot;
  readonly servedAt: number;
}
/** A synchronous holder with its snapshot read straight from it, at the moment of the call. */
const hostMarks = (marks: DocumentMarks): HostMarks => {
  const snapshot = (ref: DocumentKey) =>
    Effect.sync(
      (): MarkSnapshot => ({
        ...(marks.observedSince === undefined ? {} : { observedSince: marks.observedSince }),
        changedAt: marks.changedAt(ref),
        ...(marks.generation ? { generation: marks.generation(ref) } : {}),
      }),
    );
  return {
    ...marks,
    snapshot,
    readFrame: (ref, _frameKey, servedAt) =>
      Effect.gen(function* () {
        const at = servedAt ?? (yield* Clock.currentTimeMillis);
        return { marks: yield* snapshot(ref), servedAt: at };
      }),
  };
};

/** The one refusal an apply over a newer change mark gets. */
const STALE_READ = "This read is no longer verified against Revit; read again, then apply.";

/** An apply rests on the read taken at `takenAt`; a later mark on its document refuses it undispatched. */
export function assertFresh(marks: DocumentMarks, ref: DocumentKey, takenAt: string | null): void {
  const at = takenAt === null ? Number.NaN : Date.parse(takenAt);
  if (!Number.isFinite(at) || (marks.observedSince ?? 0) > at || (marks.changedAt(ref) ?? 0) > at)
    throw new Refused({ problem: "document.stale", status: 409, message: STALE_READ });
}

/** The one refusal a sealed write gets when its document's mark moved after the plan. */
const PLAN_CHANGED =
  "Plan changed (documentMark): Revit changed this document after the plan; plan the current Work again.";

/**
 * A sealed write rests on the mark its plan sealed. Waits for events already received but still
 * being applied, so a received change cannot hide behind the cache.
 * Ceiling: a change Revit has not yet reported to the host is invisible here.
 */
export async function assertSealed(
  marks: DocumentMarks,
  ref: DocumentKey,
  sealed: { observedSince: number | null; changedAt: number | null },
): Promise<void> {
  await marks.settled?.();
  if (
    (marks.observedSince ?? null) !== sealed.observedSince ||
    marks.changedAt(ref) !== sealed.changedAt
  )
    throw new Refused({ problem: "plan.changed", status: 409, message: PLAN_CHANGED });
}

/**
 * The host's one marks holder, fed by `@pe/host-core` `RevitFleet.events`: the Reading observer
 * and every apply share it. Time is the layer's `Clock`; closing the layer's scope ends the
 * event fiber automatically.
 */
export class HostDocumentMarks extends Context.Service<HostDocumentMarks, HostMarks>()(
  "pe/DocumentMarks",
) {
  static readonly layer = Layer.effect(
    HostDocumentMarks,
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const clock = yield* Clock.Clock;
      // ponytail: one row per key ever seen by this host process; evict on a size bound if it grows.
      const marks = new Map<DocumentKey, number>();
      const generations = new Map<DocumentKey, number>();
      const openBySession = new Map<string, Set<DocumentKey>>();
      let generation = 0;
      const listeners = new Set<(changed: readonly DocumentKey[]) => void>();
      let tail = Promise.resolve();
      const touch = (keys: readonly DocumentKey[], atMs: number) => {
        if (!keys.length) return;
        tail = tail.then(() => {
          const next = ++generation;
          for (const key of keys) {
            marks.set(key, atMs);
            generations.set(key, next);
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
      return hostMarks({
        observedSince: clock.currentTimeMillisUnsafe(),
        changedAt: (ref) => marks.get(ref) ?? null,
        generation: (ref) => generations.get(ref) ?? 0,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        settled: () => tail,
      });
    }),
  );
  /**
   * The live holder, each snapshot and frame kept as a taking of exactly the values it answered,
   * for exactly that ref (and frame), at the moment the reading asked. The synchronous accessors
   * stay the live holder's.
   */
  static readonly capturing = (writer: RecordingWriter, observed?: TakingObserver) =>
    Layer.effect(
      HostDocumentMarks,
      Effect.map(
        Effect.service(HostDocumentMarks),
        (live): HostMarks => ({
          ...live,
          ...markSelectors(captureSelector(writer, observed), live),
        }),
      ),
    );
  /**
   * Recorded marks only: `snapshot` and `readFrame` replay the exact recorded values (and frame
   * time) for that ref, under the root's explicit binding when one is given. No clock, no bridge,
   * nothing moves. The synchronous accessors have no recorded answer, so they refuse rather than
   * invent one.
   */
  static readonly recorded = (
    reader: RecordingReader,
    bindings: ReadonlyMap<string, string> = new Map(),
  ) => {
    const unrecorded = () => {
      throw new InvalidRead({
        message: "A recording answers document marks only through snapshot(ref) or readFrame",
        status: 409,
        problem: "recording.miss",
      });
    };
    const marks = markSelectors(replaySelector(reader, bindings));
    return Layer.succeed(HostDocumentMarks, {
      get observedSince(): number {
        return unrecorded();
      },
      changedAt: unrecorded,
      subscribe: () => () => {},
      ...marks,
      readFrame: (ref, frameKey, servedAt) =>
        Effect.flatMap(marks.readFrame(ref, frameKey), (frame) =>
          servedAt === undefined || servedAt === frame.servedAt
            ? Effect.succeed(frame)
            : Effect.fail(
                new InvalidRead({
                  message: `Frame ${frameKey} was served at ${frame.servedAt}, not ${servedAt}`,
                  status: 409,
                  problem: "recording.mismatch",
                }),
              ),
        ),
    } satisfies HostMarks);
  };
  /** Tests only: a host that observes no Revit, so nothing ever changes. Never a production fallback. */
  static readonly none = Layer.succeed(
    HostDocumentMarks,
    hostMarks({ changedAt: () => null, subscribe: () => () => {} }),
  );
}

const markSelection = (key: DocumentKey, frame: string | null) => ({
  input: { kind: "marks", key, frame } as const,
  scope: canonicalJson(key),
});

const markSelectors = (
  select: SelectRecorded,
  live?: HostMarks,
): Pick<HostMarks, "snapshot" | "readFrame"> => {
  const owner = () => {
    if (!live) throw Error("Recorded marks cannot use the live owner");
    return live;
  };
  return {
    snapshot: (ref) =>
      select(
        () => markSelection(ref, null),
        markSnapshot,
        () => owner().snapshot(ref),
      ),
    readFrame: (ref, frame, servedAt) =>
      select(
        () => markSelection(ref, frame),
        markFrame,
        () => owner().readFrame(ref, frame, servedAt),
      ),
  };
};
