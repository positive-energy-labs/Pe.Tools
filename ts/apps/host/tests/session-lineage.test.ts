import { documentKeySchema } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { SSE_EVENT_TYPES } from "@pe/host-contracts/pe-revit-contract";
import { RevitFleet, RevitTransport } from "@pe/host-core";
import { revitFleetLayer } from "@pe/host-core/fleet";
import { Effect, Layer, Stream } from "effect";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { openRevit } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { listBridgeSessions } from "../src/local-ops.ts";
import type { RevitOperatorService } from "../src/local/revit-transport.ts";
import { machineSources } from "../src/machine.ts";
import { openShellState } from "../src/places.ts";
import { bindShellInventory } from "../src/session-inventory.ts";
import { settle } from "./effect-test.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

test("machineSources maps SDK custody cleanly without synthesizing controlled for user_owned sessions", async () => {
  const operatorRow = openRevit(
    { id: "sdk-op", pid: 1001, processStartUtc: "2026-12-24T10:00:00.000Z" },
    [],
    { custody: "operator" },
  );
  const userRow = openRevit(
    { id: "sdk-user", pid: 1002, processStartUtc: "2026-12-24T10:01:00.000Z" },
    [],
    { custody: "user_owned" },
  );
  const operator = {
    listSessions: async () => [operatorRow, userRow],
  } as unknown as RevitOperatorService;
  const sources = machineSources(
    {} as never,
    operator,
    {} as never,
    resolveDesktopHostConfig(),
    {} as never,
  );
  const rows = await settle(sources.sessions());
  expect(rows.map((r) => ({ id: r.launchId, custody: r.custody }))).toEqual([
    { id: "sdk-op", custody: "controlled" },
    { id: "sdk-user", custody: "observed" },
  ]);
});

test("save-as lineage event advances shell watermark and relocates open places", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-shell-lineage-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const docA = documentKeySchema.parse("doc:before-save-as");
  const docB = documentKeySchema.parse("doc:after-save-as");
  const docC = documentKeySchema.parse("doc:after-second-save-as");
  const fenceBefore = { incarnationId: "inc-1", openId: "1", keyEpoch: 0 };
  const docASummary = makeTrackedDoc({
    key: docA,
    openIncarnationId: "inc-1",
    openSequence: 1,
    revisionSequence: 0,
    title: "Model A",
    isActive: true,
  });
  const docBSummary = makeTrackedDoc({
    key: docB,
    openIncarnationId: "inc-1",
    openSequence: 1,
    revisionSequence: 2,
    keyEpoch: 1,
    title: "Model B",
    isActive: true,
  });
  const docCSummary = makeTrackedDoc({
    key: docC,
    openIncarnationId: "inc-1",
    openSequence: 1,
    revisionSequence: 3,
    keyEpoch: 2,
    title: "Model C",
    isActive: true,
  });
  const mem = createInMemoryTestLayer();
  const transport = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.concat(
        Stream.make({
          complete: true,
          sessions: [
            {
              sessionId: "s-1",
              year: 2026,
              process: { id: 1, startUtcUnixMs: 1, instanceId: "inst-1" },
              sdkSessionId: null,
              buildStamp: null,
              selector: { lane: null, serviceName: null, sourceRoot: null, installedRoot: null },
            },
          ],
        }),
        Stream.never,
      ),
      listDocs: () => Effect.succeed([docCSummary]),
      events: () =>
        Stream.concat(
          Stream.make(
            makeSseEvent(1, SSE_EVENT_TYPES.docLineage, {
              kind: "opened",
              document: docASummary,
            } as never),
            makeSseEvent(2, SSE_EVENT_TYPES.docLineage, {
              kind: "saved_as",
              document: docBSummary,
              previousDocumentKeyId: docA,
              previousFence: docASummary.fence,
            } as never),
            makeSseEvent(3, SSE_EVENT_TYPES.docLineage, {
              kind: "key_changed",
              document: docCSummary,
              previousDocumentKeyId: docB,
              previousFence: docBSummary.fence,
            } as never),
          ),
          Stream.never,
        ),
      invokeOp: (_sid, req) =>
        Effect.succeed(
          makeOpEnvelope({ requestId: req.requestId, opName: req.opName, verdict: "committed" }),
        ),
      getOp: (_sid, requestId) =>
        Effect.succeed(makeOpEnvelope({ requestId, opName: "op.unknown", verdict: "rejected" })),
      cancelOp: (_sid, requestId) =>
        Effect.succeed({
          requestId,
          productId: "Pe.Tools",
          cancelRequested: false,
          alreadySettled: false,
        }),
    }),
  );
  const layer = revitFleetLayer.pipe(Layer.provideMerge(Layer.mergeAll(mem.layer, transport)));
  const shell = openShellState(stateTree(dir));
  await shell.ingest({
    documents: [{ key: docA, fence: fenceBefore }],
    sessions: [],
    lineage: [],
  });
  const opened = await shell.answer({
    kind: "open-place",
    reads: {},
    requestId: randomUUID(),
    ...shell.issuePlaceTicket(),
    destination: { route: "duct-systems", document: docA, work: null, fields: {} },
  });
  if (opened.kind !== "place-saved") throw Error(`open refused: ${JSON.stringify(opened)}`);

  const moved: string[] = [];
  const listed = await settle(
    Effect.scoped(
      Effect.gen(function* () {
        const fleet = yield* RevitFleet;
        for (let i = 0; i < 50; i++) {
          const r = yield* fleet.roster;
          if (r.documents.length > 0 && (r.lineage?.length ?? 0) >= 2) break;
          yield* Effect.sleep("10 millis");
        }
        const sessions = yield* listBridgeSessions(fleet.roster);
        yield* bindShellInventory(fleet, shell, {}, async (moves, commit) => {
          moved.push(...moves.map((m) => `${m.from}->${m.to}`));
          commit();
        });
        return sessions;
      }).pipe(Effect.provide(layer)),
    ),
  );
  const lineage = listed.sessions[0]?.lineage ?? [];
  expect(lineage).toHaveLength(2);
  expect(lineage.map((ev) => ev.seq)).toEqual([1, 2]);
  expect(new Set(lineage.map((ev) => ev.lineageId)).size).toBe(2);
  expect(moved).toEqual([`${docA}->${docB}`, `${docB}->${docC}`]);
  expect(shell.place(opened.place.id)?.document).toBe(docC);
});
