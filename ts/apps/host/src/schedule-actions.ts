import { scheduleReadingSchema, scheduleCatalogSchema } from "./reads/schedule-data.ts";
import { createHash } from "node:crypto";
import {
  canonicalRouteInput,
  scheduleGridSnapshotSchema,
  scheduleReads,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import type {
  RevitDetailSchedules,
  RevitCatalogSchedules,
  RevitDetailParameterValues,
} from "@pe/host-contracts/generated";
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

const scheduleReadingAddress = (document: DocumentKey, scheduleUniqueId: string) =>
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
          workspaceId: e.scheduleUniqueId
            ? scheduleReadingAddress(document, e.scheduleUniqueId)
            : null,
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
  const typeEdits: RevitDetailParameterValues.Req.ParameterValueEdit[] = [];
  const seenTypes = new Set<string>();
  for (const row of entry.rows ?? []) {
    for (const binding of row.bindings ?? []) {
      const targetRef = binding.targets?.length === 1 ? binding.targets[0] : undefined;
      if (
        !targetRef?.uniqueId ||
        targetRef.scope !== "type" ||
        !Number.isInteger(targetRef.parameterId) ||
        seenTypes.has(targetRef.uniqueId)
      )
        continue;
      seenTypes.add(targetRef.uniqueId);
      typeEdits.push({
        elementId: targetRef.elementId ?? 0,
        uniqueId: targetRef.uniqueId,
        parameterId: targetRef.parameterId,
        value: targetRef.rawValue ?? "",
        ...(targetRef.rawValue != null ? { rawInternal: true } : {}),
      });
    }
  }
  const REACH_BATCH = 500;
  const types: NonNullable<RevitDetailParameterValues.Res.Response["types"]> = [];
  for (let i = 0; i < typeEdits.length; i += REACH_BATCH) {
    const reach = yield* readFleet<RevitDetailParameterValues.Res.Response>(
      fleet,
      target,
      "revit.detail.parameter-values",
      { edits: typeEdits.slice(i, i + REACH_BATCH), expectedDocumentKey: document },
      undefined,
      "schedule.grid.snapshot",
    );
    if (reach.types?.length) types.push(...reach.types);
  }
  const capturedAt = new Date().toISOString();
  const snapshot = yield* productDecode(scheduleGridSnapshotSchema, {
    ...entry,
    types,
    documentTitle: response.documentTitle,
    takenAt: capturedAt,
    truncated: response.page?.isTruncated ?? entry.rows.length >= input.maxRows,
  });
  if (!snapshot.scheduleUniqueId)
    return yield* productRefusal("Schedule unique identity is missing");
  const workspaceId = scheduleReadingAddress(document, snapshot.scheduleUniqueId);
  yield* fleetCurrentDocumentEffect(fleet, target, "project", process);
  const value = { target, process, document, workspaceId, snapshot, capturedAt };
  const reading = yield* productDecode(scheduleReadingSchema, {
    ...value,
    id: createHash("sha256").update(canonicalRouteInput(value)).digest("hex"),
  });
  return yield* productIO("schedule.read", () => store.saveSchedule(reading));
});
