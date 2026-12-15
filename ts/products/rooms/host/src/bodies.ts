import {
  addressSchema,
  documentActTargetSchema,
  documentKeySchema,
  type DocumentActTarget,
} from "@pe/host-contracts/agent";
import type { Address } from "@pe/host-contracts/agent/target";
/** The Rooms bodies the kernel calls outside a command: the HTTP route, the local operations, the host files and the snapshot call. */
import { Effect } from "effect";

import type { HostBodies } from "@pe/host-contracts/agent/product";
import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import { RevitRead } from "@pe/host-core";
import { type EmitCall, type LocalRun } from "@pe/host-internal/product";
import { productDecode, productRefusal, productTry } from "@pe/host-internal/product-command";
import { product } from "@pe/rooms-contract/product";
import {
  takeoffSnapshotInput,
  takeoffSnapshotSchema,
  type TakeoffSnapshot,
} from "@pe/rooms-contract/takeoffs";
import type { z } from "zod";
import { rhvacRunnerOps } from "./rhvac-portable.ts";
import {
  projectTakeoffSnapshot,
  projectTakeoffViews,
  takeoffProjectIndexRequest,
} from "./takeoff-ops.ts";
import { takeoffs, type Deps } from "./takeoffs.ts";

/** GUID case and Windows path case/separators do not distinguish documents. */
const sameAddress = (a: Address, b: Address): boolean =>
  a.replaceAll("/", "\\").toLowerCase() === b.replaceAll("/", "\\").toLowerCase();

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
  snapshot,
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
    return live(
      lifetime.data,
      takeoffSnapshotSchema.parse(projectTakeoffSnapshot(body, opening.title, views)),
    );
  },
};

// Unannotated, so `implement()` checks the table against what the declaration emits.
export const emits = {
  observations: Effect.fn("Takeoffs.bindSnapshot")(function* ({
    target,
    request,
  }: EmitCall["call"]) {
    const input = yield* productDecode(nativeRequestSchema("takeoffs.snapshot"), request ?? {});
    return Effect.gen(function* () {
      const native = yield* RevitRead;
      const document = (yield* native.roster).documents.find(
        (row) => row.sessionId === target.session && row.act.key === target.key,
      );
      if (!document?.address)
        return yield* productRefusal(
          "Snapshot requires an exact open saved document",
          "takeoffs.snapshot",
        );
      const at = yield* productDecode(addressSchema, document.address);
      const [result, index] = yield* Effect.all(
        [
          native.native("takeoffs.snapshot", { request: input, target, via: null }),
          native.native("revit.catalog.project-index", {
            request: takeoffProjectIndexRequest,
            target,
            via: null,
          }),
        ],
        { concurrency: "unbounded" },
      );
      const body = yield* productDecode(nativeResponseSchema("takeoffs.snapshot"), result.body);
      const project = yield* productDecode(
        nativeResponseSchema("revit.catalog.project-index"),
        index.body,
      );
      const snapshot = yield* productDecode(
        takeoffSnapshotSchema,
        yield* productTry("takeoffs.snapshot", () =>
          projectTakeoffSnapshot(body, document.title, projectTakeoffViews(project)),
        ),
      );
      if (!sameAddress(snapshot.reading.at, at))
        return yield* productRefusal("Snapshot returned a different document", "takeoffs.snapshot");
      return { capture: live(document.act, snapshot), value: result.body };
    });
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

export const local: Omit<Bodies["local"], "rhvac.sync" | "rhvac.launch"> = {
  "takeoffs.saved": ({ captureId, ...input }, deps) =>
    Effect.tryPromise({
      try: () => query(deps, { ...input, capture: captureId, saved: true }),
      catch: (error) => productRefusal(String(error), "takeoffs.saved", 400),
    }),
  "rhvac.open": rhvacRunnerOps.open,
  "rhvac.assemblies": rhvacRunnerOps.assemblies,
  "rhvac.takeoff": rhvacRunnerOps.takeoff,
  "rhvac.list": rhvacRunnerOps.list,
};
