import {
  decisionSubjectSchema,
  feedDep,
  readingValueSchema,
  type DocumentKey,
  type ReadingValue,
} from "@pe/host-contracts/agent";
import { HomeRead, RhvacRunner } from "@pe/host-core";
import { Readings, type ConsumedReading, type ReadingPublisher } from "@pe/host-core/readings";
import { defineRead, recordFeedDep } from "@pe/host-core/reads";
import { productRefusal } from "@pe/host-internal/product-command";
import { readRhvacCopy } from "@pe/host-internal/rhvac-file";
import {
  CALCULATED_MARK,
  chosenHouse,
  isManualJEnabled,
  LOADS_CALCULATED,
} from "@pe/loads/contract/calculated-loads";
import {
  chosenReport,
  IMPORTED_MARK,
  LOADS_REPORT,
  LOADS_SYSTEMS,
} from "@pe/loads/contract/imported-report";
import {
  importedLoadReport,
  publishedReport,
  publishedSystems,
} from "@pe/loads/contract/read-report";
import { product, REPORT_CHANGES } from "@pe/rooms/product";
import { Effect } from "effect";
import { z } from "zod";
import { reportChanges } from "./report-changes.ts";
import type { Deps } from "./takeoffs.ts";

const changesHandle = product.readings.reportChanges.handle;
const loadsHandle = product.readings.loads.handle;
type Side = NonNullable<z.output<typeof loadsHandle.data>["imported"]>;
type Earlier = z.output<typeof changesHandle.data>["earlier"][number];

export const publishReportChanges = (deps: Deps): ReadingPublisher =>
  Effect.fn("Rooms.reportChanges")(function* (subject) {
    const target = subject as DocumentKey;
    yield* recordFeedDep(feedDep.receipts(target));
    const { decisions } = yield* (yield* HomeRead).decisions(target);
    const { source } = chosenReport(decisions);
    const cited = new Map<string, Pick<Earlier, "fileName" | "sha256" | "acceptedFor">>();
    for (const { key, inEffect } of decisions) {
      const decision = inEffect?.decision;
      if (key.product !== "rooms" || key.cell !== "supply-cfm" || decision?.kind !== "value")
        continue;
      const report = decision.citations?.[0];
      const rests = decision.basis?.inputs.some(({ reading }) => reading === LOADS_REPORT);
      if (!report || !rests || report.sha256 === source?.sha256) continue;
      const held = cited.get(report.sha256);
      cited.set(report.sha256, {
        sha256: report.sha256,
        fileName: report.label ?? "An earlier report",
        acceptedFor: [...(held?.acceptedFor ?? []), decisionSubjectSchema.parse(key.subject)],
      });
    }
    const now: ConsumedReading = deps.readings
      ? yield* deps.readings.consume(LOADS_REPORT, target)
      : { ok: false, reason: "this host reads no load reports" };
    const systems =
      deps.readings && now.ok && cited.size
        ? yield* deps.readings.consume(LOADS_SYSTEMS, target)
        : null;
    const earlier = yield* Effect.forEach(cited.values(), (report) =>
      Effect.gen(function* () {
        if (!now.ok) return yield* productRefusal(now.reason);
        const { sha256, fileName } = report;
        const copy = deps.cited(target, sha256);
        const file = yield* readRhvacCopy(sha256, fileName, copy, deps.cache).pipe(
          deps.rhvac
            ? Effect.provideService(RhvacRunner, deps.rhvac)
            : Effect.provide(RhvacRunner.unavailable),
        );
        const before = yield* importedLoadReport(file, fileName);
        const named = (value: ReadingValue, rows: ReadonlyMap<string, { label: string }>) => ({
          value: rows.get(String(value.value))?.label ?? value.value,
        });
        const changes = reportChanges(now.declaration, publishedReport(before).rows, now.rows).map(
          (change) => ({
            ...change,
            fields: change.fields.map((row) =>
              row.field === "System"
                ? {
                    ...row,
                    recorded: named(row.recorded, publishedSystems(before).rows),
                    current: named(row.current, systems?.ok ? systems.rows : new Map()),
                  }
                : row,
            ),
          }),
        );
        return { ...report, error: null, changes };
      }).pipe(
        Effect.catch(({ message }) => Effect.succeed({ ...report, error: message, changes: [] })),
      ),
    );
    const facts: z.output<typeof changesHandle.data> = {
      fileName: source?.fileName ?? null,
      sha256: now.ok && now.sha256 === source?.sha256 ? source!.sha256 : null,
      earlier,
    };
    return {
      facts,
      rows: new Map(
        earlier.flatMap(({ changes }) =>
          changes.map(({ id, label, kind }) => [
            id,
            { label, values: { change: { value: kind } } },
          ]),
        ),
      ),
    };
  });

export const reportChangesRead = defineRead(changesHandle, ({ target }) =>
  Effect.gen(function* () {
    const read = yield* (yield* Readings).consume(REPORT_CHANGES, target);
    if (!read.ok) return yield* productRefusal(read.reason, REPORT_CHANGES);
    return changesHandle.data.parse(read.facts);
  }),
);

const buildingFacts = z.object({
  building: z.object({ values: z.record(z.string(), readingValueSchema) }),
});
const sideOf = (
  mark: string,
  source: { readonly fileName: string } | null,
  read: ConsumedReading,
): Side | null =>
  source && {
    mark,
    fileName: source.fileName,
    error: read.ok ? null : read.reason,
    systems: read.ok
      ? Array.from(read.rows, ([id, { label, values }]) => ({
          id,
          label: label.replace(` · ${mark}`, ""),
          values,
        }))
      : [],
    building: read.ok ? buildingFacts.parse(read.facts).building.values : {},
  };

export const loadsRead = defineRead(loadsHandle, ({ target }) =>
  Effect.gen(function* () {
    yield* recordFeedDep(feedDep.receipts(target));
    const { decisions } = yield* (yield* HomeRead).decisions(target);
    const readings = yield* Readings;
    return {
      imported: sideOf(
        IMPORTED_MARK,
        chosenReport(decisions).source,
        yield* readings.consume(LOADS_SYSTEMS, target),
      ),
      calculated: isManualJEnabled()
        ? sideOf(
            CALCULATED_MARK,
            chosenHouse(decisions).source,
            yield* readings.consume(LOADS_CALCULATED, target),
          )
        : null,
    };
  }),
);
