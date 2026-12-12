/** The Rooms bodies the kernel calls outside a command: the HTTP route, the local operations, the host files and the snapshot call. */
import { Effect } from "effect";
import {
  addressSchema,
  documentActTargetSchema,
  documentKeySchema,
  sameAddress,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
import type { HostBodies } from "@pe/host-contracts/agent/product";
import { Refused } from "@pe/host-core";
import { HostNativeRead } from "@pe/host-internal/native-read";
import { io, type EmitCall, type LocalRun } from "@pe/host-internal/product";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import type { RhvacSyncRequest } from "@pe/rooms-contract/local-operations";
import { product } from "@pe/rooms-contract/product";
import {
  takeoffSnapshotInput,
  takeoffSnapshotSchema,
  type TakeoffSnapshot,
} from "@pe/rooms-contract/takeoffs";
import {
  projectTakeoffSnapshot,
  projectTakeoffViews,
  takeoffProjectIndexRequest,
} from "./takeoff-ops.ts";
import * as rhvac from "./rhvac-ops.ts";
import { takeoffs, type Deps } from "./takeoffs.ts";

type Bodies = Required<HostBodies<typeof product, never, never, Deps, LocalRun, EmitCall>>;
const observations = product.readings.observations.handle;
/** The `observations` reading: one saved capture, the saved list, or the open document's status. */
async function query(
  deps: Deps,
  { target, capture, text, saved, document }: z.output<typeof observations.input>,
) {
  const kept = takeoffs(deps);
  if (capture) return text ? kept.savedText(capture) : kept.saved(capture);
  if (!saved) {
    if (!target) throw Error("Observation status needs an exact open document");
    return kept.status(target);
  }
  const at = document ? addressSchema.parse(document) : undefined;
  return (await kept.list())
    .filter((row) => !at || sameAddress(row.snapshot.reading.at, at))
    .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt))
    .map(({ snapshot, ...row }) => ({
      ...row,
      document: snapshot.reading.at,
      title: snapshot.world.docName,
    }));
}
/** What the kernel keeps of one snapshot. The store mints its id. */
const live = (target: DocumentActTarget, snapshot: TakeoffSnapshot) => ({
  provenance: { kind: "live" as const, target },
  capturedAt: snapshot.reading.observedAt,
  snapshot: takeoffSnapshotSchema.parse(snapshot),
});

/** The `.r10` writer of the sync command. A test injects `openFile` and `syncFile` here. */
export const commandFiles = ({ openFile, syncFile, roots }: Deps) => ({
  open: (path: string) => (openFile ? io(() => openFile(path)) : rhvac.rhvacOpen(roots, { path })),
  sync: (request: RhvacSyncRequest, expectedVersion: string) =>
    syncFile
      ? io(() => syncFile(request, expectedVersion))
      : rhvac.rhvacSync(roots, request, expectedVersion),
  applyStaged: rhvac.applyStaged,
  buildInsert: rhvac.buildRhvacInsert,
});

export const files: Bodies["files"] = {
  observation: (args, { deps }) => query(deps, observations.input.parse(args)),
  async "takeoff-capture"(args, { document, sessions }) {
    const { target, snapshot: body, views } = takeoffSnapshotInput.parse(args);
    const { address } = await document(target);
    if (!address || !sameAddress(address, addressSchema.parse(body.reading.at)))
      throw Error("Snapshot returned a different document");
    const known = await sessions();
    // The key's one roster row gives the title and the lifetime this capture is evidence for.
    const rows = known.sessions.flatMap((session) =>
      (session.openDocuments ?? []).filter((doc) => doc.key === target),
    );
    const [opening] = rows;
    const lifetime = documentActTargetSchema.safeParse({ key: target, fence: opening?.fence });
    if (!opening || rows.length !== 1 || !lifetime.success)
      throw Error("Snapshot document is no longer open");
    return live(lifetime.data, projectTakeoffSnapshot(body, opening.title, views));
  },
};

// Unannotated, so `implement()` checks the table against what the declaration emits.
export const emits = {
  observations: Effect.fnUntraced(function* ({
    target,
    key,
    request,
    scope,
    selected,
  }: EmitCall["call"]) {
    const document = yield* selected;
    if (!document?.address)
      return yield* new Refused({
        problem: "takeoffs.snapshot",
        message: "Snapshot requires an exact open saved document",
        status: 409,
      });
    const at = addressSchema.parse(document.address);
    const native = yield* HostNativeRead;
    // Both natives are per-caller admitted and joined by NativeReads: a peer fetch shares them.
    const [result, index] = yield* Effect.all(
      [
        native.read({ key, input: request ?? {}, scope }),
        native.read({
          key: "revit.catalog.project-index",
          input: takeoffProjectIndexRequest,
          scope,
        }),
      ],
      { concurrency: "unbounded" },
    );
    const snapshot = projectTakeoffSnapshot(
      nativeResponseSchema("takeoffs.snapshot").parse(result.value),
      document.title,
      projectTakeoffViews(nativeResponseSchema("revit.catalog.project-index").parse(index.value)),
    );
    if (!sameAddress(snapshot.reading.at, at))
      return yield* new Refused({
        problem: "takeoffs.snapshot",
        message: "Snapshot returned a different document",
        status: 409,
      });
    // The native reply confirmed the lifetime it read; a capture without one is no evidence.
    const ranOn = result.actualTarget.openDocumentLifetime;
    if (!("key" in ranOn) || ranOn.key !== target)
      return yield* new Refused({
        problem: "takeoffs.snapshot",
        message: "Snapshot did not confirm the requested document",
        status: 409,
      });
    return {
      capture: live(ranOn, snapshot),
      value: result.value,
      nativeRequestId: result.nativeRequestId,
      ranOn,
      document: document.address,
    };
  }),
};

export const http: Bodies["http"] = {
  "takeoffs.observations"({ query: asked, documentKey }, deps) {
    const capture = asked.get("capture") || undefined;
    const saved = asked.has("saved");
    return query(deps, {
      capture,
      saved,
      target: capture || saved ? undefined : documentKeySchema.parse(documentKey),
      text: asked.has("text"),
      document: asked.get("document") ?? undefined,
    });
  },
};

export const local: Bodies["local"] = {
  "takeoffs.saved": ({ captureId, ...input }, deps) =>
    Effect.tryPromise({
      try: () => query(deps, { ...input, capture: captureId, saved: true }),
      catch: (error) =>
        new Refused({ problem: "takeoffs.saved", message: String(error), status: 400 }),
    }),
  "rhvac.open": (input, { roots }) => rhvac.rhvacOpen(roots, input),
  "rhvac.assemblies": (input, { roots }) => rhvac.rhvacAssemblies(roots, input),
  "rhvac.sync": (input, { roots }) => rhvac.rhvacSync(roots, input),
  "rhvac.launch": (input) => rhvac.rhvacLaunch(input),
  "rhvac.takeoff": (input) => rhvac.rhvacTakeoff(input),
  "rhvac.list": (input) => rhvac.rhvacList(input),
};
