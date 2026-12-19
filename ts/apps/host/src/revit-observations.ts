import {
  documentActTargetSchema,
  type DocumentKey,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { RevitFleet, type FleetRoster } from "@pe/host-core";
import { Clock, Effect, Stream } from "effect";
import { z } from "zod";
import type { ActivityHistory } from "./activity.ts";
import type { HostFacts } from "./host-facts.ts";

const lifetimeOf = (fence: OpenFence) => JSON.stringify([fence.incarnationId, fence.openId]);

export const revitFocusSchema = z.strictObject({
  source: z.literal("revit"),
  at: z.int().positive().max(8_640_000_000_000_000),
  target: documentActTargetSchema,
  event: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("active") }),
    z.strictObject({ kind: z.literal("view"), viewId: z.string().regex(/^[0-9]{1,19}$/) }),
  ]),
});
export const revitObservationSchema = revitFocusSchema.extend({
  event: z.discriminatedUnion("kind", [
    ...revitFocusSchema.shape.event.options,
    z.strictObject({ kind: z.literal("saved"), saveAs: z.boolean() }),
    z.strictObject({ kind: z.literal("closed") }),
  ]),
});
type RevitObservation = z.infer<typeof revitObservationSchema>;

/** A roster can attest presence and a new key. Only the tracker can attest a close.
 * Observations are instants. Even a confirmed open and close say nothing about human time. */
export class RevitObservations {
  private known = new Map<string, DocumentKey>();

  constructor(
    private readonly facts: HostFacts,
    private readonly activity?: ActivityHistory,
  ) {}

  async inventory(roster: FleetRoster, observedMs: number) {
    const current = new Map<string, DocumentKey>();
    const events: Parameters<HostFacts["appendAll"]>[0][number][] = [];
    for (const {
      act: { fence, key },
    } of roster.documents) {
      const lifetime = lifetimeOf(fence);
      const prior = this.known.get(lifetime) ?? this.facts.lastDocumentKey(lifetime);
      if (prior === null) continue;
      current.set(lifetime, key);
      if (prior === key) continue;
      events.push({
        kind: "document-lifecycle",
        action: prior ? "document-moved" : "document-opened",
        document: prior ?? key,
        next: key,
        lifetime,
      });
    }
    await this.facts.appendAll(events, observedMs);
    this.known = current;
  }

  async native(observation: RevitObservation, process: { pid: number; processStartMs: number }) {
    const {
      at,
      target: { key, fence },
      event,
    } = observation;
    switch (event.kind) {
      case "closed": {
        const lifetime = lifetimeOf(fence);
        await this.facts.appendAll(
          [
            {
              kind: "document-lifecycle",
              action: "document-closed",
              document: key,
              next: null,
              lifetime,
            },
          ],
          at,
        );
        this.known.delete(lifetime);
        return;
      }
      case "saved":
        return this.facts.appendAll(
          [
            {
              kind: "document-saved",
              document: key,
              fence,
              saveAs: event.saveAs,
            },
          ],
          at,
        );
      case "active":
      case "view":
        this.activity?.observe({ ...observation, event, ...process });
    }
  }
}

export const observeDocuments = Effect.fn("RevitObservations.bind")(function* (
  observer: RevitObservations,
) {
  const fleet = yield* RevitFleet;
  // Consume the event's snapshot, never a later roster sampled after shell ingestion.
  yield* Effect.forkScoped(
    Stream.runForEach(fleet.events, (event) =>
      event.type !== "roster"
        ? Effect.void
        : Effect.gen(function* () {
            const at = yield* Clock.currentTimeMillis;
            yield* Effect.tryPromise(() => observer.inventory(event.roster, at)).pipe(
              Effect.catch(() =>
                Effect.logWarning("Document inventory observation could not be stored"),
              ),
            );
          }),
    ),
  );
});
