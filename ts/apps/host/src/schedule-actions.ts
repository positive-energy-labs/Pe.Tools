import type { ObservationFiles } from "@pe/host-internal/observation-files";
import { sdkSession, SdkSession } from "./sdk-session.ts";
import { createHash } from "node:crypto";
import { Effect } from "effect";
import {
  scheduleReadingSchema,
  canonicalRouteInput,
  scheduleReads,
  scheduleGridSnapshotSchema,
  scheduleCatalogSchema,
  type DocumentKey,
  type DocumentRef,
  type ScheduleReadKey,
} from "@pe/agent-contracts";
import {
  type RevitDetailSchedules,
  type RevitCatalogSchedules,
} from "@pe/host-contracts/generated";
import { readBridge } from "./bridge.ts";
import { type RevitBridge } from "@pe/host-internal/bridge";
import { refused } from "@pe/host-internal/command-executor";
import {
  readOriginalProcess,
  type NativeProcess,
  type SdkReceiptReader,
} from "./native-receipts.ts";

const scheduleWorkId = (document: DocumentKey, scheduleUniqueId: string) =>
  `schedule:${createHash("sha256")
    .update(canonicalRouteInput([document, scheduleUniqueId]))
    .digest("hex")}`;

async function current(
  bridge: RevitBridge["Service"],
  target: DocumentRef,
  documentKey: DocumentKey,
  process?: NativeProcess,
) {
  // effect-edge: island, phase 5
  const session = await Effect.runPromise(
    SdkSession.resolve(bridge, { session: target.session }).pipe(
      Effect.mapError((error) => refused(error.message)),
    ),
  );
  const doc = session.state?.openDocuments.find((d) => d.openId === target.openId);
  if (
    !doc ||
    doc.key !== documentKey ||
    doc.isFamilyDocument ||
    (process &&
      (session.processId !== process.pid ||
        session.processStartUtcUnixMs !== Date.parse(process.processStartUtc)))
  )
    throw refused("The exact schedule document lifetime/process is unavailable");
  return { session, doc };
}
export async function readSchedule(
  raw: { key: string; input?: unknown; target?: { key: DocumentKey; ref: DocumentRef } },
  captures: ObservationFiles,
  bridge: RevitBridge["Service"],
  deps: { sdk?: SdkReceiptReader } = {},
) {
  if (!Object.hasOwn(scheduleReads, raw.key)) throw refused("Unknown schedule read");
  const key = raw.key as ScheduleReadKey;
  if (key === "schedule.grid.saved")
    return captures.schedule(scheduleReads[key].input.parse(raw.input).id);
  if (key === "schedule.grid.history")
    return captures.scheduleHistory(scheduleReads[key].input.parse(raw.input).workspaceId);
  if (key === "schedule.grid.work")
    return captures.scheduleWork(scheduleReads[key].input.parse(raw.input).workspaceId);
  if (!raw.target) throw refused("A document key is required for a live Schedule reading");
  const { key: document, ref: target } = raw.target;
  // effect-edge: island, phase 5
  await Effect.runPromise(
    sdkSession(bridge, { documentKey: document, bridgeSessionId: target.session }, deps.sdk),
  );
  const { session } = await current(bridge, target, document);
  if (!session.processId || session.processStartUtcUnixMs == null)
    throw refused("Original process identity unavailable");
  const process = await readOriginalProcess(
    session.processId,
    session.processStartUtcUnixMs,
    deps.sdk,
  );
  await current(bridge, target, document, process);
  if (key === "schedule.grid.catalog") {
    scheduleReads[key].input.parse(raw.input ?? {});
    // effect-edge: island, phase 5
    const catalog = await Effect.runPromise(
      readBridge<RevitCatalogSchedules.Res.Response>(bridge, target, "revit.catalog.schedules", {
        projection: { view: "Summary" },
        budget: { maxEntries: 500 },
      }),
    );
    await current(bridge, target, document, process);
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
  // effect-edge: island, phase 5
  const response = await Effect.runPromise(
    readBridge<RevitDetailSchedules.Res.Response>(bridge, target, "revit.detail.schedules", {
      query,
    }),
  );
  if (response.entries.length !== 1) throw refused("Read requires exactly one resolved schedule");
  const entry = response.entries[0]!;
  if (input.scheduleId != null && entry.scheduleId !== input.scheduleId)
    throw refused("Schedule read returned another subject");
  const capturedAt = new Date().toISOString();
  const snapshot = scheduleGridSnapshotSchema.parse({
    ...entry,
    documentTitle: response.documentTitle,
    takenAt: capturedAt,
    truncated: response.page?.isTruncated ?? entry.rows.length >= input.maxRows,
  });
  if (!snapshot.scheduleUniqueId) throw refused("Schedule unique identity is missing");
  const workspaceId = scheduleWorkId(document, snapshot.scheduleUniqueId);
  await current(bridge, target, document, process);
  const value = {
    target,
    process,
    document,
    workspaceId,
    snapshot,
    capturedAt,
  };
  return scheduleReadingSchema.parse({
    ...value,
    id: createHash("sha256").update(canonicalRouteInput(value)).digest("hex"),
  });
}
