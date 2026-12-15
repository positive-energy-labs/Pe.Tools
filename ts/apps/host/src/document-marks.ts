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
import { Context, Effect, Layer } from "effect";
import type { DocumentKey } from "@pe/host-contracts/agent";
import { Refused, FleetIntake } from "@pe/host-core";

export interface DocumentMarks {
  /** No reading taken while disconnected can establish continuity for apply. */
  readonly complete?: boolean;
  /** Earliest read this host can judge against its own observed change events. */
  readonly observedSince?: number;
  /** When this exact open document last changed in Revit, or null while it never has. */
  readonly changedAt: (ref: DocumentKey) => number | null;
  /** Resolves once every event the host has received so far is reflected in the marks; a fake has none pending. */
  readonly settled?: () => Promise<void>;
}

const STALE_READ = "This read is no longer verified against Revit; read again, then apply.";

/** An apply rests on the read taken at `takenAt`; a later mark on its document refuses it undispatched. */
export function assertFresh(marks: DocumentMarks, ref: DocumentKey, takenAt: string | null): void {
  const at = takenAt === null ? Number.NaN : Date.parse(takenAt);
  if (
    marks.complete === false ||
    !Number.isFinite(at) ||
    (marks.observedSince ?? 0) >= at ||
    (marks.changedAt(ref) ?? 0) >= at
  )
    throw new Refused({ problem: "document.stale", status: 409, message: STALE_READ });
}

/** Apply sees the same synchronous decision as the read clock. */
export class HostDocumentMarks extends Context.Service<HostDocumentMarks, DocumentMarks>()(
  "pe/DocumentMarks",
) {
  static readonly layer = Layer.effect(
    HostDocumentMarks,
    Effect.map(FleetIntake, (intake) => ({
      get complete() {
        return intake.complete;
      },
      get observedSince() {
        return intake.observedSince;
      },
      changedAt: intake.changedAt,
    })),
  );
  /** Tests only: a host that observes no Revit, so nothing ever changes. Never a production fallback. */
  static readonly none = Layer.succeed(HostDocumentMarks, {
    changedAt: () => null,
  });
}
