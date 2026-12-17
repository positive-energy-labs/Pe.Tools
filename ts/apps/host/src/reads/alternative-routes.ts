/**
 * The History door's design alternatives and canonical targets (ADR 0075, J6). Local only, like
 * History; every write is live (a viewed point never writes) and takes the caller's `Writer`.
 *
 * Schedule readings are evidence: they say which owner a cell writes and where else it shows. A
 * staged value goes to the one `parameter-values` Work owner, live or inside an alternative, and an
 * alternative keeps the readings it used so their evidence outlives the disposable cache.
 */
import {
  type Caller,
  adoptionConflictsSchema,
  alternativeAdoptRequestSchema,
  alternativeForkRequestSchema,
  alternativeWorkRequestSchema,
  canonicalTargetKey,
  documentKeySchema,
  parameterValuesWork,
  targetsResolveRequestSchema,
  targetsStageRequestSchema,
  type DocumentKey,
  type TargetResolution,
  type ViewCell,
} from "@pe/host-contracts/agent";
import {
  HeavyReadCache,
  Refused,
  RequestIdentity,
  RunRegistry,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { DesignAlternatives, type ReadingEvidence } from "@pe/host-core/history";
import {
  affectedBy,
  occurrencesOf,
  requireLive,
  resolveCell,
  type ScheduleView,
} from "@pe/host-core/selection";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { z } from "zod";

import { requireHostMount } from "../command-registry.ts";
import { makeScheduleHeavyStore } from "../heavy-read-stores.ts";
import { InvalidRead } from "../http-problems.ts";
import { scheduleReadingSchema, type ScheduleReading } from "./schedule-data.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const asInvalid = (error: Refused) =>
  new InvalidRead({ message: error.message, status: error.status, problem: error.problem });

const decode = <T>(schema: z.ZodType<T>, raw: unknown): Effect.Effect<T, InvalidRead> => {
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? Effect.succeed(parsed.data)
    : Effect.fail(
        new InvalidRead({
          message: z.prettifyError(parsed.error),
          status: 400,
          problem: "read.input",
        }),
      );
};

const jsonBody = <T>(request: HttpServerRequest.HttpServerRequest, schema: z.ZodType<T>) =>
  request.json.pipe(
    Effect.mapError(
      () => new InvalidRead({ message: "Invalid JSON body", status: 400, problem: "read.input" }),
    ),
    Effect.flatMap((raw) => decode(schema, raw)),
  );

const queryOf = (request: HttpServerRequest.HttpServerRequest) =>
  new URL(request.originalUrl, "http://host").searchParams;

/** A structured refusal in the one pe error envelope, so the error layer passes it through whole. */
const conflict = (code: string, message: string, details: object) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message, details } }, { status: 409 });

const readingBytes = (reading: ScheduleReading): ReadingEvidence => ({
  id: reading.id,
  bytes: encoder.encode(JSON.stringify(reading)),
});

/** `localHistory`: History's own local-access rule, which these doors share. */
export const alternativeRoutes = (
  localHistory: (caller: Caller) => Effect.Effect<void, InvalidRead>,
) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const alternatives = yield* DesignAlternatives;
      const runs = yield* RunRegistry;
      const workWrite = yield* WorkWrite;
      const store = makeScheduleHeavyStore(yield* HeavyReadCache);

      const local = Effect.gen(function* () {
        const identity = yield* RequestIdentity;
        yield* localHistory(identity.caller);
        return identity;
      });
      /** A live, admitted write: never under a viewed point, never for a read-only session. */
      const live = (request: HttpServerRequest.HttpServerRequest) =>
        Effect.gen(function* () {
          const identity = yield* local;
          yield* requireLive(request.headers).pipe(Effect.mapError(asInvalid));
          return yield* writer(identity).pipe(
            Effect.provideService(RunRegistry, runs),
            Effect.mapError(asInvalid),
          );
        });

      /** One retained reading: the disposable cache first, then the alternative's own evidence. */
      const readingOf = (id: string, kept: ReadonlyArray<ReadingEvidence>) =>
        Effect.gen(function* () {
          const cached = yield* Effect.tryPromise(() => store.schedule(id)).pipe(Effect.option);
          if (Option.isSome(cached)) return cached.value;
          const own = kept.find((entry) => entry.id === id);
          if (!own) return null;
          const parsed = scheduleReadingSchema.safeParse(JSON.parse(decoder.decode(own.bytes)));
          return parsed.success ? parsed.data : null;
        });

      /** The views a resolution may look in, all of the asked document; readings of another are named. */
      const viewsOf = Effect.fn("Alternatives.views")(function* (
        document: DocumentKey,
        ids: ReadonlyArray<string>,
        alternativeId: string | null,
      ) {
        const kept = alternativeId
          ? yield* alternatives.readings(alternativeId).pipe(Effect.orElseSucceed(() => []))
          : [];
        const views: ScheduleView[] = [];
        const readings: ScheduleReading[] = [];
        const foreign = new Set<string>();
        for (const id of new Set(ids)) {
          const reading = yield* readingOf(id, kept);
          if (!reading) continue;
          if (reading.document !== document) foreign.add(id);
          else {
            views.push({ reading: id, snapshot: reading.snapshot });
            readings.push(reading);
          }
        }
        return { views, readings, foreign };
      });

      const resolve = (cell: ViewCell, views: ReadonlyArray<ScheduleView>, foreign: Set<string>) =>
        foreign.has(cell.reading)
          ? ({
              kind: "refused",
              cell,
              code: "document-mismatch",
              message: `Reading ${cell.reading} is of another document`,
            } satisfies TargetResolution)
          : resolveCell(cell, views);

      const resolveMount = requireHostMount("POST", "/pe/targets/resolve", "Reading");
      yield* router.add(resolveMount.method, resolveMount.path, (request) =>
        Effect.gen(function* () {
          yield* local;
          const input = yield* jsonBody(request, targetsResolveRequestSchema);
          const { views, foreign } = yield* viewsOf(
            input.document,
            [...input.cells.map((cell) => cell.reading), ...input.views],
            null,
          );
          return HttpServerResponse.jsonUnsafe({
            resolutions: input.cells.map((cell) => resolve(cell, views, foreign)),
          });
        }),
      );

      const stageMount = requireHostMount("POST", "/pe/targets/stage", "Act");
      yield* router.add(stageMount.method, stageMount.path, (request) =>
        Effect.gen(function* () {
          const by = yield* live(request);
          const input = yield* jsonBody(request, targetsStageRequestSchema);
          const into = input.into;
          const { views, readings, foreign } = yield* viewsOf(
            input.document,
            [input.cell.reading],
            into.kind === "alternative" ? into.alternativeId : null,
          );
          const resolution = resolve(input.cell, views, foreign);
          if (resolution.kind === "refused")
            return conflict("target.refused", resolution.message, { resolution });
          const { target, name } = resolution;
          if (into.kind === "alternative") {
            const revised = yield* alternatives
              .revise(
                into.alternativeId,
                {
                  expectedRevision: into.expectedRevision,
                  parameters: [{ target, name, value: input.value }],
                  readings: readings.map(readingBytes),
                },
                by,
              )
              .pipe(Effect.mapError(asInvalid));
            if (revised.document !== input.document)
              return yield* new InvalidRead({
                message: "The alternative is of another document",
                status: 409,
                problem: "selection.document-mismatch",
              });
            return HttpServerResponse.jsonUnsafe({ resolution, revision: revised.revision });
          }
          const entry = input.value === null ? {} : { value: { target, name, value: input.value } };
          const written = yield* workWrite
            .put(
              parameterValuesWork(input.document),
              {
                patches: [{ path: ["targets", canonicalTargetKey(target)], ...entry }],
                expectedRevision: into.expectedRevision,
                label: `Stage ${name ?? "value"}`,
              },
              by,
            )
            .pipe(Effect.mapError(asInvalid));
          return HttpServerResponse.jsonUnsafe({ resolution, revision: written.revision });
        }),
      );

      const listMount = requireHostMount("GET", "/pe/alternatives", "Reading");
      yield* router.add(listMount.method, listMount.path, (request) =>
        Effect.gen(function* () {
          yield* local;
          const document = yield* decode(documentKeySchema, queryOf(request).get("document"));
          const listed = yield* alternatives.list(document).pipe(Effect.mapError(asInvalid));
          return HttpServerResponse.jsonUnsafe({ alternatives: listed });
        }),
      );

      const getMount = requireHostMount("GET", "/pe/alternatives/:id", "Reading");
      yield* router.add(getMount.method, getMount.path, (request) =>
        Effect.gen(function* () {
          yield* local;
          const { id } = yield* HttpRouter.params;
          const raw = queryOf(request).get("revision");
          const revision = raw === null ? undefined : yield* decode(z.coerce.number().int(), raw);
          return HttpServerResponse.jsonUnsafe(
            yield* alternatives.get(id!, revision).pipe(Effect.mapError(asInvalid)),
          );
        }),
      );

      const forkMount = requireHostMount("POST", "/pe/alternatives", "Act");
      yield* router.add(forkMount.method, forkMount.path, (request) =>
        Effect.gen(function* () {
          const by = yield* live(request);
          const input = yield* jsonBody(request, alternativeForkRequestSchema);
          const kept: ReadingEvidence[] = [];
          for (const id of input.readings) {
            const reading = yield* readingOf(id, []);
            if (!reading || reading.document !== input.document)
              return yield* new InvalidRead({
                message: `Reading ${id} is not a retained reading of ${input.document}`,
                status: 409,
                problem: "alternative.evidence",
              });
            kept.push(readingBytes(reading));
          }
          const forked = yield* alternatives
            .fork({ ...input, readings: kept }, by)
            .pipe(Effect.mapError(asInvalid));
          return HttpServerResponse.jsonUnsafe(forked);
        }),
      );

      const workMount = requireHostMount("POST", "/pe/alternatives/:id/work", "Act");
      yield* router.add(workMount.method, workMount.path, (request) =>
        Effect.gen(function* () {
          const by = yield* live(request);
          const { id } = yield* HttpRouter.params;
          const input = yield* jsonBody(request, alternativeWorkRequestSchema);
          return HttpServerResponse.jsonUnsafe(
            yield* alternatives.revise(id!, input, by).pipe(Effect.mapError(asInvalid)),
          );
        }),
      );

      const adoptMount = requireHostMount("POST", "/pe/alternatives/:id/adopt", "Act");
      yield* router.add(adoptMount.method, adoptMount.path, (request) =>
        Effect.gen(function* () {
          const by = yield* live(request);
          const { id } = yield* HttpRouter.params;
          const input = yield* jsonBody(request, alternativeAdoptRequestSchema);
          const outcome = yield* alternatives
            .adopt(id!, input, by)
            .pipe(Effect.mapError(asInvalid));
          if (outcome.kind === "adopted") return HttpServerResponse.jsonUnsafe(outcome);
          // Name every element a conflicting target reaches, from the views asked and the
          // alternative's own evidence; nothing was written.
          const chosen = yield* alternatives.get(id!).pipe(Effect.mapError(asInvalid));
          const { views } = yield* viewsOf(
            chosen.document,
            [
              ...input.views,
              ...chosen.evidence.flatMap((e) => (e.kind === "schedule-reading" ? [e.id] : [])),
            ],
            id!,
          );
          const conflicts = outcome.conflicts.map((conflict) => {
            const occurrences = conflict.target ? occurrencesOf(conflict.target, views) : [];
            return { ...conflict, occurrences, affected: affectedBy(occurrences) };
          });
          const details: z.infer<typeof adoptionConflictsSchema> = {
            ...outcome,
            live: [...outcome.live],
            conflicts,
          };
          return conflict(
            "alternative.conflicts",
            `${conflicts.length} target(s) changed both live and in the alternative; nothing was written`,
            details,
          );
        }),
      );
    }),
  );
