import {
  scheduleReadingSchema,
  type ScheduleReading,
  scheduleGridSnapshotSchema,
  scheduleCatalogSchema,
} from "./reads/schedule-data.ts";
import { createHash } from "node:crypto";
import { canonicalRouteInput, scheduleReads, type DocumentKey } from "@pe/host-contracts/agent";
import type { RevitDetailSchedules, RevitCatalogSchedules } from "@pe/host-contracts/generated";
import type { HeavyReadCache, RevitFleet } from "@pe/host-core";
import { productDecode, productIO, productRefusal } from "@pe/host-internal/product-command";
import type { ReadReuse } from "@pe/host-core/reads";
import { Clock, Effect } from "effect";
import {
  type DocumentSelection,
  processOfSession,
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
  reuse?: ReadReuse["Service"],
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
  if (key === "schedule.grid.catalog") {
    const { process, act, session } = yield* fleetLifetimeEffect(fleet, raw.target, "project");
    const target = { ...act, session: session.sessionId };
    const document = act.key;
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
  if (!reuse) return yield* productRefusal("Schedule snapshot requires live read services");
  const result = yield* reuse.read<ScheduleReading>({
    key: "revit.detail.schedules",
    caller: "schedule.grid.snapshot",
    request: { query },
    pinned: query.kind !== "CurrentActiveView",
    target: typeof raw.target === "string" ? { key: raw.target } : raw.target,
    schedule: {
      id: (reading) => reading.id,
      load: store.findSchedule,
      publish: store.saveSchedule,
    },
    decode: (body, version, target, session) =>
      Effect.gen(function* () {
        const response = body as RevitDetailSchedules.Res.Response;
        const process = processOfSession(session);
        const document = target.key;
        if (response.entries.length !== 1)
          return yield* productRefusal("Read requires exactly one resolved schedule");
        const entry = response.entries[0]!;
        if (input.scheduleId != null && entry.scheduleId !== input.scheduleId)
          return yield* productRefusal("Schedule read returned another subject");
        const capturedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
        const snapshot = yield* productDecode(scheduleGridSnapshotSchema, {
          ...entry,
          documentTitle: response.documentTitle,
          takenAt: capturedAt,
          truncated:
            response.issues?.some((issue) => issue.code === "ScheduleRowsTruncated") ?? false,
          pageTruncated: response.page?.isTruncated ?? false,
        });
        if (!snapshot.scheduleUniqueId)
          return yield* productRefusal("Schedule unique identity is missing");
        const workspaceId = scheduleWorkId(document, snapshot.scheduleUniqueId);
        const value = { target, version, process, document, workspaceId, snapshot, capturedAt };
        return yield* productDecode(scheduleReadingSchema, {
          ...value,
          id: createHash("sha256").update(canonicalRouteInput(value)).digest("hex"),
        });
      }),
  });
  return result.value;
});
