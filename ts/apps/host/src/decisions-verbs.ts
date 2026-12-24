import {
  decisionSetIdSchema,
  decisionsReadRequestSchema,
  decisionsRecordRequestSchema,
  type Actor,
  type Caller,
} from "@pe/host-contracts/agent";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { ContentStore, Refused, RevitFleet } from "@pe/host-core";
import {
  citeDocument,
  readDecisions,
  recordDecision,
  seedDecisions,
  type DecisionPlace,
} from "@pe/host-core/decisions";
import { projectBindingSchema } from "@pe/host-core/fleet";
import { desktopProject } from "@pe/host-internal/home-files";
import { projectHomeAcceptance } from "@pe/host-internal/target-homes";
import { Effect, Option, Schema } from "effect";
import { readFile } from "node:fs/promises";
import type { z } from "zod";
import { recordingPerson } from "./last-person.ts";

const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, status, message });

export const decisionPlace = Effect.fn("decisions.place")(function* (folder: string, set: string) {
  const accepted = projectHomeAcceptance(folder);
  const home = yield* (yield* ContentStore)
    .locate(folder)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (accepted.kind === "refused" || Option.isNone(home))
    return yield* refuse(
      "decision.folder-unreachable",
      `The project folder ${folder} cannot be reached from this computer right now. Pe cannot say what has been decided there; that is not the same as nothing decided.`,
      503,
    );
  const { root, label } = desktopProject(accepted);
  return {
    homeId: home.value.homeId,
    set: decisionSetIdSchema.parse(set),
    label,
    rootChars: root.length,
  } satisfies DecisionPlace;
});

const placeOf = Effect.fn("decisions.placeOf")(function* (
  named: { readonly folder?: string | undefined; readonly set?: string | undefined },
  scope: HostSessionScope | undefined,
) {
  const stamped = scope?.documentKey
    ? (yield* (yield* RevitFleet).roster).documents.find(
        (doc) =>
          doc.act.key === scope.documentKey &&
          (scope.bridgeSessionId === undefined || doc.sessionId === scope.bridgeSessionId),
      )?.projectBinding
    : undefined;
  const folder = named.folder ?? (stamped?.state === "bound" ? stamped.path : null);
  const set = named.set ?? (stamped?.state === "bound" ? stamped.set : null);
  if (!folder || !set)
    return yield* refuse(
      "decision.set-unknown",
      stamped?.state === "moved-or-copy"
        ? "This model is open from somewhere other than where it was stamped. Answer moved or copy first; until then Pe does not know which decision set it belongs to."
        : "Pe does not know which decision set this is. Target a model whose project folder is chosen, or pass folder and set.",
    );
  return yield* decisionPlace(folder, set);
});

export const readDecisionsVerb = (
  input: z.output<typeof decisionsReadRequestSchema>,
  scope: HostSessionScope | undefined,
) => Effect.flatMap(placeOf(input, scope), (place) => readDecisions(place, input.key));

export const recordDecisionVerb = Effect.fn("decisions.recordVerb")(function* (
  input: z.output<typeof decisionsRecordRequestSchema>,
  scope: HostSessionScope | undefined,
  caller: Caller,
) {
  const recordedBy = yield* recordingPerson;
  const place = yield* placeOf(input, scope);
  const person: Actor = { kind: "person", key: recordedBy };
  const byPerson = caller.kind === "human" || caller.kind === "page";
  const proposedBy: Actor = byPerson ? (input.proposedBy ?? person) : { kind: "pea" };
  const accepted = byPerson && proposedBy.kind === "pea" ? { acceptedBy: recordedBy } : {};
  const { citePath, decision } = input;
  if (citePath !== undefined && decision.kind !== "value")
    return yield* refuse("decision.citation", "Only a value cites a document.", 422);
  const citation =
    citePath === undefined
      ? {}
      : {
          citation: yield* citeDocument(
            place,
            yield* Effect.tryPromise({
              try: () => readFile(citePath),
              catch: (error) =>
                refuse(
                  "decision.citation",
                  `The cited document ${citePath} could not be read on this computer: ${String(error)}`,
                ),
            }),
          ),
        };
  return yield* recordDecision(
    place,
    { ...decision, ...citation, proposedBy, ...accepted },
    recordedBy,
    input.saw,
  );
});

const decodeBinding = Schema.decodeUnknownOption(projectBindingSchema);

export const seedCopiedSet = Effect.fn("decisions.seedCopiedSet")(function* (stamp: unknown) {
  const binding = Option.getOrUndefined(decodeBinding(stamp));
  if (binding?.state !== "bound" || !binding.path || !binding.set || !binding.from) return null;
  return yield* seedDecisions(
    yield* decisionPlace(binding.path, binding.set),
    decisionSetIdSchema.parse(binding.from),
  );
});
