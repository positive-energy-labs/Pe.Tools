import {
  canonicalRouteInput,
  scheduleReads,
  scheduleGridSnapshotSchema,
  scheduleCatalogSchema,
  type DocumentKey,
  type DocumentActTarget,
  type ScheduleReadKey,
} from "@pe/host-contracts/agent";
import type { RevitDetailSchedules, RevitCatalogSchedules } from "@pe/host-contracts/generated";
import { documentFreshnessVersion, sha256Hex, type HeavyReadCache } from "@pe/host-core";
import { refused, type CommandFleet } from "@pe/host-internal/product";
import { Effect } from "effect";
import { fleetCurrentDocument, fleetLifetime, readFleet } from "./fleet-helpers.ts";
import { makeScheduleHeavyStore } from "./heavy-read-stores.ts";

const scheduleWorkId = (document: DocumentKey, scheduleUniqueId: string) =>
  `schedule:${sha256Hex(canonicalRouteInput([document, scheduleUniqueId]))}`;

export async function readSchedule(
  raw: { key: string; input?: unknown; target?: DocumentActTarget & { session?: string } },
  cache: HeavyReadCache["Service"],
  fleet: CommandFleet,
) {
  if (!Object.hasOwn(scheduleReads, raw.key)) throw refused("Unknown schedule read");
  const key = raw.key as ScheduleReadKey;
  const store = makeScheduleHeavyStore(cache);
  if (key === "schedule.grid.saved")
    return store.schedule(scheduleReads[key].input.parse(raw.input).id);
  if (key === "schedule.grid.history")
    return store.scheduleHistory(scheduleReads[key].input.parse(raw.input).workspaceId);
  if (key === "schedule.grid.work")
    return store.scheduleWork(scheduleReads[key].input.parse(raw.input).workspaceId);
  if (!raw.target) throw refused("A document key is required for a live Schedule reading");
  const target = raw.target;
  const document = target.key;
  const { process, document: row } = await fleetLifetime(fleet, target, "project");
  if (key === "schedule.grid.catalog") {
    scheduleReads[key].input.parse(raw.input ?? {});
    // effect-edge: island, phase 5
    const catalog = await Effect.runPromise(
      readFleet<RevitCatalogSchedules.Res.Response>(fleet, target, "revit.catalog.schedules", {
        projection: { view: "Summary" },
        budget: { maxEntries: 500 },
      }),
    );
    await fleetCurrentDocument(fleet, target, "project", process);
    return scheduleCatalogSchema.parse({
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
  const input = scheduleReads["schedule.grid.snapshot"].input.parse(raw.input ?? {});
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
  const verify = async () => {
    const current = await fleetCurrentDocument(fleet, target, "project", process);
    if (documentFreshnessVersion(current.document) !== documentFreshnessVersion(row))
      throw refused("The document changed during the schedule read");
  };
  // Switching views need not change the document revision. The roster has no active view id.
  // effect-edge: island, phase 5
  const roster = await Effect.runPromise(fleet.roster);
  const reusable = query.kind !== "CurrentActiveView" && roster.complete;
  const reading = await store.getOrComputeSchedule(
    row,
    query,
    async (capturedAt) => {
      // effect-edge: island, phase 5
      const response = await Effect.runPromise(
        readFleet<RevitDetailSchedules.Res.Response>(fleet, target, "revit.detail.schedules", {
          query,
        }),
      );
      if (response.entries.length !== 1)
        throw refused("Read requires exactly one resolved schedule");
      const entry = response.entries[0]!;
      if (input.scheduleId != null && entry.scheduleId !== input.scheduleId)
        throw refused("Schedule read returned another subject");
      const snapshot = scheduleGridSnapshotSchema.parse({
        ...entry,
        documentTitle: response.documentTitle,
        takenAt: capturedAt,
        truncated: response.page?.isTruncated ?? entry.rows.length >= input.maxRows,
      });
      if (!snapshot.scheduleUniqueId) throw refused("Schedule unique identity is missing");
      const workspaceId = scheduleWorkId(document, snapshot.scheduleUniqueId);
      await verify();
      return {
        id: sha256Hex(crypto.randomUUID()),
        process,
        document,
        workspaceId,
        snapshot,
        capturedAt,
      };
    },
    reusable,
  );
  await verify();
  return reading;
}
