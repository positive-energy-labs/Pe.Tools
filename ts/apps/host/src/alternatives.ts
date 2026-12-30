import {
  alternativeAdoptRequestSchema,
  alternativeEditRequestSchema,
  alternativeForkRequestSchema,
  alternativeGetRequestSchema,
  alternativeListRequestSchema,
  bindWork,
  SPACE_PROPOSALS_ROUTE,
  targetsResolveRequestSchema,
  type DocumentKey,
  type TargetResolution,
} from "@pe/host-contracts/agent";
import { CheckpointHistory, HeavyReadCache, Refused, writerFromContext } from "@pe/host-core";
import { DesignAlternatives, type ReadingEvidence } from "@pe/host-core/history";
import { affectedBy, occurrencesOf, resolveCell, type ScheduleView } from "@pe/host-core/selection";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { z } from "zod";

import { requireHostMount } from "./command-registry.ts";
import { makeScheduleHeavyStore } from "./heavy-read-stores.ts";
import { InvalidRead } from "./http-problems.ts";
import { scheduleReadingSchema } from "./reads/schedule-data.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const decode = <T>(schema: z.ZodType<T>, raw: unknown): Effect.Effect<T, Refused> => {
  const parsed = schema.safeParse(raw);
  return parsed.success
    ? Effect.succeed(parsed.data)
    : Effect.fail(
        new Refused({
          next: { kind: "again" },
          problem: "read.input",
          status: 400,
          message: z.prettifyError(parsed.error),
        }),
      );
};

const makeScheduleViews = Effect.gen(function* () {
  const alternatives = yield* DesignAlternatives;
  const store = makeScheduleHeavyStore(yield* HeavyReadCache);

  const readingOf = (id: string, kept: ReadonlyArray<ReadingEvidence>) =>
    Effect.gen(function* () {
      const cached = yield* Effect.tryPromise(() => store.schedule(id)).pipe(Effect.option);
      if (Option.isSome(cached)) return cached.value;
      const own = kept.find((entry) => entry.id === id);
      if (!own) return null;
      const parsed = scheduleReadingSchema.safeParse(JSON.parse(decoder.decode(own.bytes)));
      return parsed.success ? parsed.data : null;
    });

  const viewsOf = Effect.fn("Alternatives.views")(function* (
    document: DocumentKey,
    ids: ReadonlyArray<string>,
    alternativeId: string | null,
  ) {
    const kept = alternativeId
      ? yield* alternatives.readings(alternativeId).pipe(Effect.orElseSucceed(() => []))
      : [];
    const views: ScheduleView[] = [];
    const foreign = new Set<string>();
    for (const id of new Set(ids)) {
      const reading = yield* readingOf(id, kept);
      if (!reading) continue;
      if (reading.document !== document) foreign.add(id);
      else views.push({ reading: id, snapshot: reading.snapshot });
    }
    return { views, foreign };
  });
  return { readingOf, viewsOf };
});

const fork = Effect.fn("Alternatives.forkOperation")(function* (raw: unknown) {
  const by = yield* writerFromContext;
  const input = yield* decode(alternativeForkRequestSchema, raw);
  const alternatives = yield* DesignAlternatives;
  const { readingOf } = yield* makeScheduleViews;
  const readings: ReadingEvidence[] = [];
  for (const id of input.readings) {
    const reading = yield* readingOf(id, []);
    if (!reading || reading.document !== input.document)
      return yield* new Refused({
        next: { kind: "again" },
        message: `Reading ${id} is not a retained reading of ${input.document}. Read the schedule again and pass its new id, or omit readings.`,
        status: 409,
        problem: "alternative.evidence",
      });
    readings.push({ id: reading.id, bytes: encoder.encode(JSON.stringify(reading)) });
  }
  const point =
    input.point ??
    (input.parent
      ? (yield* alternatives.get(input.parent.alternativeId, input.parent.revision)).basePointId
      : (yield* (yield* CheckpointHistory).record(input.document, { kind: "captured" })).id);
  return yield* alternatives.fork({ ...input, point, readings }, by);
});

const edit = Effect.fn("Alternatives.editOperation")(function* (raw: unknown) {
  const by = yield* writerFromContext;
  const input = yield* decode(alternativeEditRequestSchema, raw);
  const alternatives = yield* DesignAlternatives;
  const { document } = yield* alternatives.get(input.alternativeId);
  const proposed = input.edits && {
    key: bindWork(SPACE_PROPOSALS_ROUTE, document),
    doc: { edits: input.edits },
  };
  return yield* alternatives.revise(
    input.alternativeId,
    {
      expectedRevision: input.expectedRevision,
      work: [...(input.work ?? []), ...(proposed ? [proposed] : [])],
    },
    by,
  );
});

const adopt = Effect.fn("Alternatives.adoptOperation")(function* (raw: unknown) {
  const by = yield* writerFromContext;
  const input = yield* decode(alternativeAdoptRequestSchema, raw);
  const alternatives = yield* DesignAlternatives;
  const outcome = yield* alternatives.adopt(input.alternativeId, input, by);
  if (outcome.kind !== "conflicts") return outcome;
  const chosen = yield* alternatives.get(input.alternativeId);
  const { viewsOf } = yield* makeScheduleViews;
  const { views } = yield* viewsOf(
    chosen.document,
    [
      ...input.views,
      ...chosen.evidence.flatMap((e) => (e.kind === "schedule-reading" ? [e.id] : [])),
    ],
    input.alternativeId,
  );
  return {
    ...outcome,
    conflicts: outcome.conflicts.map((conflict) => {
      const occurrences = conflict.target ? occurrencesOf(conflict.target, views) : [];
      return { ...conflict, occurrences, affected: affectedBy(occurrences) };
    }),
  };
});

export const alternativeReads = {
  "alternatives.list": Effect.fn("Alternatives.listOperation")(function* (raw: unknown) {
    const { document } = yield* decode(alternativeListRequestSchema, raw);
    return { alternatives: yield* (yield* DesignAlternatives).list(document) };
  }),
  "alternatives.get": Effect.fn("Alternatives.getOperation")(function* (raw: unknown) {
    const { alternativeId, revision } = yield* decode(alternativeGetRequestSchema, raw);
    return yield* (yield* DesignAlternatives).get(alternativeId, revision);
  }),
};
export const alternativeWrites = {
  "alternatives.fork": fork,
  "alternatives.edit": edit,
  "alternatives.adopt": adopt,
};

export const targetsResolveRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const { viewsOf } = yield* makeScheduleViews;
    const mount = requireHostMount("POST", "/pe/targets/resolve", "Reading");
    yield* router.add(mount.method, mount.path, (request) =>
      Effect.gen(function* () {
        const raw = yield* request.json.pipe(
          Effect.mapError(
            () =>
              new Refused({
                next: { kind: "again" },
                message: "Invalid JSON body",
                status: 400,
                problem: "read.input",
              }),
          ),
        );
        const input = yield* decode(targetsResolveRequestSchema, raw);
        const { views, foreign } = yield* viewsOf(
          input.document,
          [...input.cells.map((cell) => cell.reading), ...input.views],
          null,
        );
        return HttpServerResponse.jsonUnsafe({
          resolutions: input.cells.map((cell) =>
            foreign.has(cell.reading)
              ? ({
                  kind: "refused",
                  cell,
                  code: "document-mismatch",
                  message: `Reading ${cell.reading} is of another document`,
                } satisfies TargetResolution)
              : resolveCell(cell, views),
          ),
        });
      }).pipe(
        Effect.catchTag("Refused", ({ message, status, problem }) =>
          Effect.fail(new InvalidRead({ message, status, problem })),
        ),
      ),
    );
  }),
);
