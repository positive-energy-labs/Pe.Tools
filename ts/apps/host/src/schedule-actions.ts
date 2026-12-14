import {
  scheduleReadingSchema,
  scheduleGridSnapshotSchema,
  scheduleCatalogSchema,
} from "./reads/schedule-data.ts";
import { createHash } from "node:crypto";
import { canonicalRouteInput, scheduleReads, type DocumentKey } from "@pe/host-contracts/agent";
import type { RevitDetailSchedules, RevitCatalogSchedules } from "@pe/host-contracts/generated";
import type { HeavyReadCache, RevitFleet } from "@pe/host-core";
import { productDecode, productIO, productRefusal } from "@pe/host-internal/product-command";
import { Effect } from "effect";
import {
  type DocumentSelection,
  fleetCurrentDocumentEffect,
  fleetLifetimeEffect,
  readFleet,
} from "./fleet-helpers.ts";
import { makeScheduleHeavyStore } from "./heavy-read-stores.ts";

const scheduleWorkId = (document: DocumentKey, scheduleUniqueId: string) =>
  `schedule:${createHash("sha256")
    .update(canonicalRouteInput([document, scheduleUniqueId]))
    .digest("hex")}`;

export const readSchedule = Effect.fn("Schedule.read")(function* (
  raw: { key: string; input?: unknown; target?: DocumentSelection },
  cache: HeavyReadCache["Service"],
  fleet: RevitFleet["Service"],
) {
  if (!Object.hasOwn(scheduleReads, raw.key)) return yield* productRefusal("Unknown schedule read");
  const key = raw.key as keyof typeof scheduleReads;
  const store = makeScheduleHeavyStore(cache);
  if (key === "schedule.grid.saved") {
    const { id } = yield* productDecode(scheduleReads[key].input, raw.input);
    return yield* productIO("schedule.read", () => store.schedule(id));
  }
  if (key === "schedule.grid.history") {
    const { workspaceId } = yield* productDecode(scheduleReads[key].input, raw.input);
    return yield* productIO("schedule.read", () => store.scheduleHistory(workspaceId));
  }
  if (key === "schedule.grid.work") {
    const { workspaceId } = yield* productDecode(scheduleReads[key].input, raw.input);
    return yield* productIO("schedule.read", () => store.scheduleWork(workspaceId));
  }
  if (!raw.target)
    return yield* productRefusal("A document key is required for a live Schedule reading");
  const { process, act, session } = yield* fleetLifetimeEffect(fleet, raw.target, "project");
  const target = { ...act, session: session.sessionId };
  const document = act.key;
  if (key === "schedule.grid.catalog") {
    yield* productDecode(scheduleReads[key].input, raw.input ?? {});
    const catalog = yield* readFleet<RevitCatalogSchedules.Res.Response>(
      fleet,
      target,
      "revit.catalog.schedules",
      { projection: { view: "Summary" }, budget: { maxEntries: 500 } },
    );
    yield* fleetCurrentDocumentEffect(fleet, target, "project", process);
    return yield* productDecode(scheduleCatalogSchema, {
      schedules: catalog.entries
        .filter((e) => !e.isTemplate)
        .map((e) => ({
          scheduleId: e.scheduleId,
          workspaceId: e.scheduleUniqueId ? scheduleWorkId(document, e.scheduleUniqueId) : null,
          name: e.name,
          categoryName: e.categoryName,
          rowCount: e.visibleBodyRowCount,
          isPlacedOnSheet: e.isPlacedOnSheet,
        })),
    });
  }
  const input = yield* productDecode(
    scheduleReads["schedule.grid.snapshot"].input,
    raw.input ?? {},
  );
  const query = {
    ...(input.scheduleId != null
      ? { kind: "ScheduleReferences", scheduleIds: [input.scheduleId] }
      : input.scheduleName
        ? { kind: "ScheduleNames", scheduleNames: [input.scheduleName] }
        : { kind: "CurrentActiveView" }),
    projection: {
      view: "Rows",
      includeColumns: true,
      includeRows: true,
      includeCellValues: true,
      includeBindings: true,
    },
    budget: { maxRowsPerEntry: input.maxRows },
  };
  const response = yield* readFleet<RevitDetailSchedules.Res.Response>(
    fleet,
    target,
    "revit.detail.schedules",
    { query },
  );
  if (response.entries.length !== 1)
    return yield* productRefusal("Read requires exactly one resolved schedule");
  const entry = response.entries[0]!;
  if (input.scheduleId != null && entry.scheduleId !== input.scheduleId)
    return yield* productRefusal("Schedule read returned another subject");
  const capturedAt = new Date().toISOString();
  const snapshot = yield* productDecode(scheduleGridSnapshotSchema, {
    ...entry,
    documentTitle: response.documentTitle,
    takenAt: capturedAt,
    truncated: response.page?.isTruncated ?? entry.rows.length >= input.maxRows,
  });
  if (!snapshot.scheduleUniqueId)
    return yield* productRefusal("Schedule unique identity is missing");
  const workspaceId = scheduleWorkId(document, snapshot.scheduleUniqueId);
  yield* fleetCurrentDocumentEffect(fleet, target, "project", process);
  const value = { target, process, document, workspaceId, snapshot, capturedAt };
  const reading = yield* productDecode(scheduleReadingSchema, {
    ...value,
    id: createHash("sha256").update(canonicalRouteInput(value)).digest("hex"),
  });
  return yield* productIO("schedule.read", () => store.saveSchedule(reading));
});
