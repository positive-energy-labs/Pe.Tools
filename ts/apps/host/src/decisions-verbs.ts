import { HOST_RUNTIME_SERVICE_QUERY } from "@pe/host-contracts/contracts";
import {
  citationPlaceSchema,
  decisionSetIdSchema,
  decisionsCommands,
  type Actor,
  type Caller,
  type Citation,
  type CitationSource,
  type DecisionFile,
  type LastPerson,
  regionHasPlace,
  sha256Schema,
  sourceRevisionsOf,
  type RefusalCode,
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
  citedDocument,
  foldDecisions,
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
import type { HostOffer } from "@pe/host-internal/product";
import { projectHomeAcceptance } from "@pe/host-internal/target-homes";
import { Effect, Option, Schema, type Context } from "effect";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { z } from "zod";
import { refreshProjectContent } from "./content-roots.ts";
import { keepProjectFolder, projectFolders } from "./file-homes.ts";
import { lastPersonState, recordingPerson } from "./last-person.ts";
import type { DesktopBlobStore } from "./local/blob-store.ts";
import { bindProjectFolder } from "./project-home-action.ts";

const refuse = (problem: RefusalCode, message: string, status = 409) =>
  new Refused({ next: { kind: "again" }, problem, status, message });

export const windowsRootChars = (root: string) =>
  root.replace(/^.*?\/Library\/CloudStorage\/[^/]+\//, "G:\\").length;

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
    rootChars: windowsRootChars(root),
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
  Effect.flatMap(placeOf(input, document), (place) =>
    Effect.gen(function* () {
      const reading = yield* readDecisions(place, input.key);
      const full = input.key ? yield* readDecisions(place) : reading;
      const sourceRevisions = sourceRevisionsOf(full.decisions);
      return sourceRevisions.length ? { ...reading, sourceRevisions } : reading;
    }),
  );

const SHOWN_MEDIA: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".json": "application/json",
  ".txt": "text/plain",
};

const readSource = Effect.fn("decisions.readSource")(function* (
  place: DecisionPlace,
  source: CitationSource,
) {
  if ("text" in source) {
    const { text, ...described } = source;
    const bytes: Uint8Array = new TextEncoder().encode(text);
    return { bytes, described: { mediaType: "text/plain", ...described } };
  }
  if (!("path" in source)) {
    yield* citedDocument(place, source.sha256);
    return source;
  }
  const { path, sha256, ...described } = source;
  const bytes: Uint8Array = yield* Effect.tryPromise({
    try: () => readFile(path),
    catch: (error) =>
      refuse(
        "decision.citation",
        `Nothing was recorded. The cited document ${path} could not be read on this computer: ${String(error)}`,
      ),
  });
  if (sha256 !== undefined && sha256Hex(bytes) !== sha256)
    return yield* refuse(
      "decision.citation-changed",
      `Nothing was recorded. ${path} has changed since it was read. Read it again, then record.`,
    );
  const mediaType = SHOWN_MEDIA[extname(path).toLowerCase()];
  return {
    bytes,
    described: {
      label: path.split(/[\\/]/).at(-1)!,
      ...(mediaType && { mediaType }),
      ...described,
    },
  };
});

const prepareCitations = Effect.fn("decisions.prepareCitations")(function* (
  place: DecisionPlace,
  sources: readonly CitationSource[],
) {
  const read = yield* Effect.forEach(sources, (source) => readSource(place, source));
  const unplaced = read
    .map((source) => ("bytes" in source ? source.described : source))
    .find((source) => !regionHasPlace(source));
  if (unplaced)
    return yield* refuse(
      "decision.citation-region",
      `Nothing was recorded. The region cited in ${unplaced.label ?? "a document"} needs a page, or a picture. Pass page, or the picture's image/ mediaType.`,
    );
  return read;
});

const storeCitations = Effect.fn("decisions.storeCitations")(function* (
  place: DecisionPlace,
  prepared: readonly Effect.Success<ReturnType<typeof readSource>>[],
) {
  return yield* Effect.forEach(prepared, (source) =>
    "bytes" in source
      ? Effect.map(
          citeDocument(place, source.bytes),
          (sha256): Citation => ({ sha256, ...source.described }),
        )
      : Effect.succeed(source),
  );
});

const staleRefusal = (
  standing: { readonly open: readonly DecisionFile[]; readonly replaces: readonly string[] },
  unusable: number,
  saw: readonly string[],
) => {
  const { open, replaces } = standing;
  const unseen = open.filter((file) => !saw.includes(file.sha256));
  return refuse(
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
      : `Nothing was recorded. saw names a file that is no longer open for this subject and cell.${unusable ? ` ${unusable} file(s) in the folder are not whole yet, so a coworker's decision may still be arriving.` : ""} Record again with saw ${JSON.stringify(replaces)}.`,
  );
};

export const openCitationVerb = Effect.fn("decisions.openCitation")(function* (
  named: string,
  query: unknown,
) {
  const sha256 = sha256Schema.safeParse(named).data;
  if (!sha256)
    return yield* refuse(
      "decision.citation-name",
      "A cited document is opened by its sha256: 64 lowercase hex digits.",
      400,
    );
  const {
    document,
    [HOST_RUNTIME_SERVICE_QUERY]: _service,
    ...at
  } = citationPlaceSchema.parse(query);
  const place = yield* placeOf(at, document && { key: document });
  const { files } = yield* foldDecisions(place);
  const cited = files
    .flatMap(({ decision }) => (decision.kind === "value" && decision.citations) || [])
    .filter((citation) => citation.sha256 === sha256);
  if (!cited.length)
    return yield* refuse(
      "decision.citation-unknown",
      `No decision read from ${place.label} cites ${sha256}. The decision may still be arriving.`,
      404,
    );
  const bytes = yield* citedDocument(place, sha256);
  const mediaType = cited.find((citation) => citation.mediaType)?.mediaType;
  const shown = mediaType && Object.values(SHOWN_MEDIA).includes(mediaType) ? mediaType : null;
  const charset = shown === "text/plain" || shown === "application/json" ? "; charset=utf-8" : "";
  const label = cited.find((citation) => citation.label)?.label ?? sha256;
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      "content-type": shown ? shown + charset : "application/octet-stream",
      "content-disposition": `${shown ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(label.toWellFormed())}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});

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
  const { decision } = input;
  const prepared =
    decision.kind === "value" && decision.citations
      ? yield* prepareCitations(place, decision.citations)
      : undefined;
  if (prepared?.length) {
    const current = yield* readDecisions(place, decision.key);
    const before = current.decisions[0]!;
    if (
      before.replaces.length !== new Set(input.saw).size ||
      before.replaces.some((s) => !input.saw.includes(s))
    )
      return yield* staleRefusal(before, current.unusable, input.saw);
  }
  const draft =
    decision.kind === "value"
      ? { ...decision, citations: prepared && (yield* storeCitations(place, prepared)) }
      : decision;
  const outcome = yield* recordDecision(
    place,
    { ...draft, proposedBy, ...accepted },
    recordedBy,
    input.saw,
  );
  if (outcome.recorded) return outcome;
  return yield* staleRefusal(outcome.standing, outcome.unusable, input.saw);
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

export type DecisionService = CacheDb | ContentStore | LastPerson | RevitFleet;
export type DecisionServices = Context.Context<DecisionService>;

const settle =
  (services: DecisionServices | undefined) =>
  <A, E>(verb: Effect.Effect<A, E, DecisionService>) => {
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

export const openCitation =
  (services: DecisionServices) =>
  (...args: Parameters<typeof openCitationVerb>) =>
    settle(services)(openCitationVerb(...args));

export const documentDecisions = (services: DecisionServices): DocumentDecisions => ({
  record: (...args) => settle(services)(recordDecisionVerb(...args)),
});

export const citedFile =
  (services: DecisionServices, blobs: DesktopBlobStore["Service"]): HostOffer["cited"] =>
  (key, sha256) =>
    settle(services)(
      Effect.gen(function* () {
        yield* blobs.put(yield* citedDocument(yield* placeOf({}, { key }), sha256));
        return blobs.pathOf(sha256);
      }),
    );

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
  const settled = <A, E>(verb: Effect.Effect<A, E, DecisionService>) =>
    Effect.map(settle(services)(verb), (result) => ({ result }));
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
