import {
  decisionSetIdSchema,
  decisionsCommands,
  type Actor,
  type Caller,
  type LastPerson,
} from "@pe/host-contracts/agent";
import {
  ContentStore,
  defineCommand,
  Refused,
  RevitFleet,
  sha256Hex,
  type BindContext,
  type CacheDb,
  type Command as CoreCommand,
} from "@pe/host-core";
import {
  citeDocument,
  folderUnreachable,
  MOVED_OR_COPY,
  readDecisions,
  recordDecision,
  seedable,
  seedDecisions,
  type DecisionPlace,
  type DocumentDecisions,
} from "@pe/host-core/decisions";
import { projectBindingSchema } from "@pe/host-core/fleet";
import { desktopProject } from "@pe/host-internal/home-files";
import { projectHomeAcceptance } from "@pe/host-internal/target-homes";
import { Effect, Option, Schema, type Context } from "effect";
import { readFile } from "node:fs/promises";
import type { z } from "zod";
import { refreshProjectContent } from "./content-roots.ts";
import { keepProjectFolder, projectFolders } from "./file-homes.ts";
import { lastPersonState, recordingPerson } from "./last-person.ts";
import { bindProjectFolder } from "./project-home-action.ts";

const refuse = (problem: string, message: string, status = 409) =>
  new Refused({ problem, status, message });

export const decisionPlace = Effect.fn("decisions.place")(function* (folder: string, set: string) {
  const accepted = projectHomeAcceptance(folder);
  const home = yield* (yield* ContentStore)
    .locate(folder)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (accepted.kind === "refused" || Option.isNone(home))
    return yield* refuse("decision.folder-unreachable", folderUnreachable(folder), 503);
  const { root, label } = desktopProject(accepted);
  return {
    homeId: home.value.homeId,
    set: decisionSetIdSchema.parse(set),
    label,
    rootChars: root.length,
  } satisfies DecisionPlace;
});

type Targeted = { readonly key: string; readonly session?: string | undefined } | undefined;

const stampOf = Effect.fn("decisions.stampOf")(function* (document: Targeted) {
  if (!document) return undefined;
  return (yield* (yield* RevitFleet).roster).documents.find(
    (doc) =>
      doc.act.key === document.key &&
      (document.session === undefined || doc.sessionId === document.session),
  )?.projectBinding;
});

const placeOf = Effect.fn("decisions.placeOf")(function* (
  named: { readonly folder?: string | undefined; readonly set?: string | undefined },
  document: Targeted,
) {
  const stamped = yield* stampOf(document);
  const folder = named.folder ?? (stamped?.state === "bound" ? stamped.path : null);
  const set = named.set ?? (stamped?.state === "bound" ? stamped.set : null);
  if (!folder || !set)
    return yield* refuse(
      "decision.set-unknown",
      stamped?.state === "moved-or-copy"
        ? MOVED_OR_COPY
        : "Pe does not know which decision set this is. Target a model whose project folder is chosen, or pass folder and set.",
    );
  return yield* decisionPlace(folder, set);
});

type ReadInput = z.output<(typeof decisionsCommands)["decisions.read"]["input"]>;
type RecordInput = z.output<(typeof decisionsCommands)["decisions.record"]["input"]>;

export const readDecisionsVerb = (input: ReadInput, document?: Targeted) =>
  Effect.flatMap(placeOf(input, document), (place) => readDecisions(place, input.key));

export const recordDecisionVerb = Effect.fn("decisions.recordVerb")(function* (
  input: RecordInput,
  document: Targeted,
  caller: Caller,
) {
  const recordedBy = yield* recordingPerson;
  const place = yield* placeOf(input, document);
  const person: Actor = { kind: "person", key: recordedBy };
  const byPerson = caller.kind === "human" || caller.kind === "page";
  const proposedBy: Actor = byPerson ? (input.proposedBy ?? person) : { kind: "pea" };
  const accepted = byPerson && proposedBy.kind === "pea" ? { acceptedBy: recordedBy } : {};
  const { citePath, citeSha256, decision } = input;
  if (citePath !== undefined && decision.kind !== "value")
    return yield* refuse("decision.citation", "Only a value cites a document.", 422);
  let citation = {};
  if (citePath !== undefined) {
    const bytes = yield* Effect.tryPromise({
      try: () => readFile(citePath),
      catch: (error) =>
        refuse(
          "decision.citation",
          `The cited document ${citePath} could not be read on this computer: ${String(error)}`,
        ),
    });
    if (citeSha256 !== undefined && sha256Hex(bytes) !== citeSha256)
      return yield* refuse(
        "decision.citation-changed",
        `Nothing was recorded. ${citePath} has changed since it was read. Read it again, then record.`,
      );
    citation = { citation: yield* citeDocument(place, bytes) };
  }
  const outcome = yield* recordDecision(
    place,
    { ...decision, ...citation, proposedBy, ...accepted },
    recordedBy,
    input.saw,
  );
  if (outcome.recorded) return outcome;
  const { open, replaces } = outcome.standing;
  const unseen = open.filter((file) => !input.saw.includes(file.sha256));
  return yield* refuse(
    "decision.stale-view",
    unseen.length
      ? `Nothing was recorded. The folder now holds ${unseen.length} open file(s) for this subject and cell that this record did not name: ${unseen
          .map(
            ({ sha256, decision: held }) =>
              `${sha256} (${held.recordedBy}, ${held.recordedAt}, ${held.kind === "value" ? JSON.stringify(held.value) : "withdrawn"})`,
          )
          .join(
            "; ",
          )}. Recording now would close a value you have not seen. Read it with decisions.read, then record again with saw ${JSON.stringify(replaces)}.`
      : `Nothing was recorded. saw names a file that is no longer open for this subject and cell.${outcome.unusable ? ` ${outcome.unusable} file(s) in the folder are not whole yet, so a coworker's decision may still be arriving.` : ""} Record again with saw ${JSON.stringify(replaces)}.`,
  );
});

const decodeBinding = Schema.decodeUnknownOption(projectBindingSchema);

export const copyCanStart = Effect.fn("decisions.copyCanStart")(function* (stamp: unknown) {
  const binding = Option.getOrUndefined(decodeBinding(stamp));
  if (binding?.path && binding.set)
    yield* seedable(yield* decisionPlace(binding.path, binding.set));
});

const RERUN =
  "Run decisions.seed on this model to finish. It is safe to repeat and only adds files, so nothing decided in the copy is undone.";

export const seedCopiedSet = Effect.fn("decisions.seedCopiedSet")(function* (stamp: unknown) {
  const binding = Option.getOrUndefined(decodeBinding(stamp));
  if (binding?.state !== "bound" || !binding.path || !binding.set || !binding.from) return null;
  const { path, set, from } = binding;
  const seeded = yield* Effect.flatMap(decisionPlace(path, set), (place) =>
    seedDecisions(place, decisionSetIdSchema.parse(from)),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof Refused
        ? refuse(
            "decision.copy-incomplete",
            `This model now has its own decision set ${set}, but copying the original's decisions into it did not finish. ${error.message} ${RERUN}`,
            error.status,
          )
        : error,
    ),
  );
  if (seeded.skipped)
    return yield* refuse(
      "decision.copy-incomplete",
      `This model has its own decision set ${set}. ${seeded.files} of the original's decisions were copied into it; ${seeded.skipped} file(s) in the original's folder were not whole yet and were left behind. ${RERUN}`,
    );
  return seeded;
});

const seedDecisionsVerb = Effect.fn("decisions.seedVerb")(function* (document: Targeted) {
  return (
    (yield* seedCopiedSet(yield* stampOf(document))) ??
    (yield* refuse(
      "decision.not-a-copy",
      "Target a model whose stamp names the decision set it was copied from. This one is not a copy, or its project folder has not been read yet.",
    ))
  );
});

const foldersVerb = (
  { open, forget }: z.output<(typeof decisionsCommands)["decisions.folders"]["input"]>,
  config: Parameters<typeof lastPersonState>[0] | undefined,
) =>
  Effect.tryPromise({
    try: async () => {
      if (!config) throw Error("This host keeps no opened project folders.");
      const state = lastPersonState(config);
      if (forget) keepProjectFolder(state, forget, false);
      if (open) {
        const { pointer } = await bindProjectFolder(open);
        keepProjectFolder(state, pointer, true);
        await refreshProjectContent(pointer);
      }
      return projectFolders(state);
    },
    catch: (error) =>
      refuse("decision.folder", error instanceof Error ? error.message : String(error), 422),
  });

export type DecisionServices = Context.Context<CacheDb | ContentStore | LastPerson | RevitFleet>;

const settle =
  (services: DecisionServices | undefined) =>
  <A, E>(verb: Effect.Effect<A, E, CacheDb | ContentStore | LastPerson | RevitFleet>) => {
    const provided: Effect.Effect<A, E | Refused> = services
      ? Effect.provide(verb, services)
      : Effect.fail(refuse("decision.store", "This host has no decision store.", 503));
    return provided.pipe(
      Effect.mapError((error) =>
        error instanceof Refused
          ? error
          : refuse("decision.store", `The decision store failed: ${String(error)}`, 500),
      ),
    );
  };

export const documentDecisions = (services: DecisionServices): DocumentDecisions => ({
  read: (document) => settle(services)(readDecisionsVerb({}, document)),
  record: (...args) => settle(services)(recordDecisionVerb(...args)),
});

export function decisionsExecutors(
  services: DecisionServices | undefined,
  config: Parameters<typeof lastPersonState>[0] | undefined,
): Record<string, CoreCommand<any, any>> {
  const bind = <I>(input: I, ctx: BindContext) =>
    Effect.succeed({
      prepared: {
        input,
        caller: ctx.by.caller,
        document: ctx.target?.kind === "document" ? ctx.target : undefined,
      },
      target: ctx.target ?? ({ kind: "host" } as const),
      claims: [],
      consumes: [],
      footprint: [],
    });
  const settled = <A, E>(
    verb: Effect.Effect<A, E, CacheDb | ContentStore | LastPerson | RevitFleet>,
  ) => Effect.map(settle(services)(verb), (result) => ({ result }));
  const { "decisions.read": read, "decisions.record": record } = decisionsCommands;
  return {
    "decisions.read": defineCommand(
      { key: "decisions.read", input: read.input },
      { bind, run: (p) => settled(readDecisionsVerb(p.input, p.document)) },
    ),
    "decisions.record": defineCommand(
      { key: "decisions.record", input: record.input },
      { bind, run: (p) => settled(recordDecisionVerb(p.input, p.document, p.caller)) },
    ),
    "decisions.folders": defineCommand(
      { key: "decisions.folders", input: decisionsCommands["decisions.folders"].input },
      { bind, run: (p) => settled(foldersVerb(p.input, config)) },
    ),
    "decisions.seed": defineCommand(
      { key: "decisions.seed", input: decisionsCommands["decisions.seed"].input },
      { bind, run: (p) => settled(seedDecisionsVerb(p.document)) },
    ),
  };
}
