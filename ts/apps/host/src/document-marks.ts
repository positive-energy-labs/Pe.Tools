import { Context, Effect, Layer, Stream } from "effect";
import {
  canonicalRouteInput,
  type DocumentEpoch,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { Refused, RevitFleet } from "@pe/host-core";

export interface DocumentMarks {
  readonly documentEpoch: RevitFleet["Service"]["documentEpoch"];
  readonly subscribe: (listener: (changed: readonly DocumentKey[]) => void) => () => void;
}

export function freshnessRefusal(
  marks: Pick<DocumentMarks, "documentEpoch">,
  key: DocumentKey,
  observed: DocumentEpoch,
): Refused | undefined {
  if (
    observed.openId === null ||
    canonicalRouteInput(marks.documentEpoch(key)) !== canonicalRouteInput(observed)
  )
    return new Refused({
      problem: "document.stale",
      status: 409,
      message: "This read is no longer verified against Revit; read again, then apply.",
    });
}

export function assertFresh(marks: DocumentMarks, key: DocumentKey, observed: DocumentEpoch): void {
  const refusal = freshnessRefusal(marks, key, observed);
  if (refusal) throw refusal;
}

/** Only feed notifications travel asynchronously. Readers always sample the fleet directly. */
export class HostDocumentMarks extends Context.Service<HostDocumentMarks, DocumentMarks>()(
  "pe/DocumentMarks",
) {
  static readonly layer = Layer.effect(
    HostDocumentMarks,
    Effect.gen(function* () {
      const fleet = yield* RevitFleet;
      const listeners = new Set<(changed: readonly DocumentKey[]) => void>();
      let previous = new Set<DocumentKey>();
      yield* Effect.forkScoped(
        Stream.runForEach(fleet.events, (event) =>
          Effect.sync(() => {
            // Session end is followed by a roster without that session.
            if (event.type === "session-ended") return;
            if (event.type === "document-changed") {
              for (const listener of listeners) listener([event.document.act.key]);
              return;
            }
            const next = new Set(event.roster.documents.map((doc) => doc.act.key));
            const closed = [...previous].filter((key) => !next.has(key));
            previous = next;
            if (closed.length) for (const listener of listeners) listener(closed);
          }),
        ),
        { startImmediately: true },
      );
      return {
        documentEpoch: fleet.documentEpoch,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    }),
  );
}
