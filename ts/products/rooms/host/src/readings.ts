import { Effect } from "effect";
import { z } from "zod";
import { bindWork, feedDep } from "@pe/host-contracts/agent";
import {
  documentFreshnessVersion,
  ProductFileRead,
  Refused,
  RevitRead,
  WorkRead,
  type ObservedOpening,
} from "@pe/host-core";
import { readValue, defineRead, recordFeedDeps } from "@pe/host-core/reads";
import { product, regionCode, takeoffsWork } from "@pe/rooms/product";
import {
  takeoffCaptureSchema,
  takeoffCaptureSummarySchema,
  withStagedAdoption,
} from "@pe/rooms/contract/takeoffs";
import { readZoneMeta } from "./takeoff-adoption.ts";
import { roomsCoreReads, planGone, ring } from "./index.ts";

const file = Effect.fn("Rooms.file")(function* <K extends keyof typeof product.files>(
  name: K,
  input: z.output<(typeof product.files)[K]["input"]>,
  opening?: ObservedOpening,
) {
  const target = "target" in input ? input.target : undefined;
  yield* recordFeedDeps([
    ...(opening ? [] : [feedDep.capture("kept")]),
    ...(target ? [feedDep.document(target)] : []),
    ...(target && !opening ? [feedDep.inventory] : []),
  ]);
  const body = yield* (yield* ProductFileRead)(name, input, opening);
  return product.files[name].output.parse(body);
});
const observations = defineRead(product.readings.observations.handle, (args) =>
  file("observation", args),
);
export const readings = {
  ...roomsCoreReads,
  observations,
  captures: defineRead(
    product.readings.captures.handle,
    Effect.fn("Takeoffs.captures")(function* ({ capture }) {
      return {
        captures: z
          .array(takeoffCaptureSummarySchema)
          .parse(yield* readValue(observations, { saved: true })),
        saved: capture
          ? takeoffCaptureSchema
              .nullable()
              .parse(yield* readValue(observations, { saved: true, capture }))
          : null,
      };
    }),
  ),
  adoption: defineRead(
    product.readings.adoption.handle,
    Effect.fn("Takeoffs.adoption")(function* ({ target, views }) {
      const revit = yield* RevitRead;
      const document = (yield* revit.documents).find((d) => d.act.key === target);
      if (!document)
        return yield* new Refused({
          next: { kind: "again" },
          problem: "stale-fence",
          status: 409,
          message: "The snapshot document is no longer open.",
        });
      const doc = { kind: "document" as const, ...document.act };
      const work = yield* (yield* WorkRead).get(bindWork("takeoffs", target));
      const staged = takeoffsWork.schema.parse(work.doc ?? {});
      const roster = views.length
        ? yield* revit.native("rooms.roster", { via: null, target: doc, request: {} })
        : null;
      const listed = new Map(
        roster?.body.levels.flatMap((level) =>
          level.views.map((row) => [row.uniqueId, { name: row.name, level: level.name }] as const),
        ),
      );
      const read = yield* Effect.forEach([...new Set(views)], (view) =>
        Effect.gen(function* () {
          const plan = listed.get(view);
          if (!plan) return null;
          const response = yield* revit
            .native("takeoffs.candidates", { via: null, target: doc, request: { view } })
            .pipe(
              Effect.catch((error) =>
                planGone(error) ? Effect.succeed(null) : Effect.fail(error),
              ),
            );
          return response && { plan, view, body: response.body };
        }),
      );
      let candidates = read.filter((row) => row !== null);
      const snapshotFor = (views: string[]) =>
        revit.native("takeoffs.snapshot", {
          via: null,
          target: doc,
          request: { views, zoneUniqueIds: [] },
        });
      let response: Effect.Success<ReturnType<typeof snapshotFor>>;
      for (;;) {
        const attempt = yield* Effect.result(snapshotFor(candidates.map((row) => row.view)));
        if (attempt._tag === "Success") {
          response = attempt.success;
          break;
        }
        if (!planGone(attempt.failure) || !candidates.length) return yield* attempt.failure;
        const surviving =
          candidates.length === 1
            ? []
            : yield* Effect.forEach(candidates, (row) =>
                snapshotFor([row.view]).pipe(
                  Effect.as(row),
                  Effect.catch((error) =>
                    planGone(error) ? Effect.succeed(null) : Effect.fail(error),
                  ),
                ),
              );
        const remaining = surviving.filter((row) => row !== null);
        if (remaining.length === candidates.length) return yield* attempt.failure;
        candidates = remaining;
      }
      const { body, version } = response;
      const { snapshot } = body;
      if (candidates.length) {
        if (version !== documentFreshnessVersion(document))
          return yield* new Refused({
            next: { kind: "again" },
            problem: "read.refresh-needed",
            status: 409,
            message: "The plan roster changed before the snapshot was read.",
          });
        yield* file(
          "takeoff-capture",
          {
            target,
            snapshot: body,
            views: candidates.map((row) => row.plan),
          },
          { ...document.act, version },
        );
      }
      return {
        rows: withStagedAdoption(
          candidates.flatMap(({ body, view }) =>
            body.regions.map((row) => {
              const adopted = row.role === "zoning-region";
              const meta = adopted && !row.unreadable ? readZoneMeta(row.blob) : null;
              return {
                key: regionCode(row.uniqueId),
                view,
                viewName: row.view,
                elementId: row.elementId,
                uniqueId: row.uniqueId,
                loops: row.loops.map(ring),
                typeName: row.typeName,
                sqft: row.sqft,
                adopted,
                checked: adopted,
                name: meta?.name || row.typeName || `${row.view} · ${row.elementId}`,
                systemTag: meta?.systemTag ?? "",
                unreadable: row.unreadable ?? null,
              };
            }),
          ),
          staged,
        ),
        unreadable: (snapshot.unreadable ?? []).map(({ parameter, reason }) => ({
          parameter,
          reason,
        })),
      };
    }),
  ),
};
