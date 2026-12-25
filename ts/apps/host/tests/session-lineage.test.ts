import { documentKeySchema } from "@pe/host-contracts/agent";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { Effect, Layer, Stream } from "effect";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { RevitFleet, RevitTransport } from "@pe/host-core";
import { revitFleetLayer } from "@pe/host-core/fleet";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { fakeSdk } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { listBridgeSessions } from "../src/local-ops.ts";
import { machineSources } from "../src/machine.ts";
import { openShellState } from "../src/places.ts";
import { bindShellInventory } from "../src/session-inventory.ts";
import { settle } from "./effect-test.ts";
import census from "./fixtures/session-census-lineage.json" with { type: "json" };

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function readSessions(result: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "pe-session-lineage-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const sdk = fakeSdk(dir);
  sdk.say({ replies: { "session list": { result } } });
  const config = {
    ...resolveDesktopHostConfig(),
    revitState: {
      kind: "isolated" as const,
      recentsFile: join(dir, "recents.json"),
      sessionFilesRoot: join(dir, "sdk-files"),
      sdkEnv: {
        PE_SESSION_FILES_ROOT: join(dir, "sdk-files"),
        PE_SESSION_REGISTRY_ROOT: join(dir, "sdk-registry"),
        PATH: sdk.path,
      },
    },
  };
  const sources = machineSources({} as never, {} as never, config, {} as never);
  return settle(sources.sessions() as Effect.Effect<readonly unknown[], Error>);
}

test("a Revit that opened a model detached stays in the list, with the lineage the SDK sent", async () => {
  expect(census.sessions[0]!.bridge.lineage).toMatchObject([
    { kind: "detach", fromFence: null },
    { kind: "detach", fromFence: null },
    { kind: "detach", fromFence: null },
    { kind: "detach", fromFence: null },
    { kind: "clone", toFence: null },
  ]);
  expect(await readSessions(census)).toEqual(census.sessions);
});

test("a lineage kind this SDK client does not know reads as unrecognised and loses no Revit", async () => {
  const newer = structuredClone(census);
  const [session] = newer.sessions;
  session!.bridge.lineage[0]!.kind = "a-later-kind";
  const other = { ...structuredClone(census.sessions[0]!), id: "sdk-other" };
  const rows = await readSessions({ ...newer, sessions: [session, other] });
  expect(rows).toMatchObject([
    { id: "sdk-session", bridge: { lineage: [{ kind: "unrecognised" }, {}, {}, {}, {}] } },
    { id: "sdk-other", bridge: { lineage: census.sessions[0]!.bridge.lineage } },
  ]);
});

test("unknown lineage event kind advances shell watermark and lets a subsequent save-as relocate places", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-shell-lineage-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const docA = documentKeySchema.parse("doc:before-save-as");
  const docB = documentKeySchema.parse("doc:after-save-as");
  const fenceBefore = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 0 };
  const fenceAfter = { incarnationId: "inc-1", openId: "open-1", keyEpoch: 1 };
  const frame = JSON.stringify({
    event: "snapshot",
    incarnationId: "inc-1",
    seq: 2,
    documents: [
      {
        openId: "open-1",
        key: docB,
        fence: fenceAfter,
        title: "Model B",
        isActive: true,
        changeRevision: 2,
        source: docB,
      },
    ],
    lineage: [
      {
        lineageId: "lin-1",
        seq: 1,
        incarnationId: "inc-1",
        kind: "future-sdk-kind",
        fromKey: docA,
        toKey: docA,
        fromFence: fenceBefore,
        toFence: fenceBefore,
      },
      {
        lineageId: "lin-2",
        seq: 2,
        incarnationId: "inc-1",
        kind: "save-as",
        fromKey: docA,
        toKey: docB,
        fromFence: fenceBefore,
        toFence: fenceAfter,
      },
    ],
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
      events: () => Stream.concat(Stream.make(frame), Stream.never),
      exchange: () => Effect.die("unexpected exchange"),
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
          if (r.documents.length > 0) break;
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
  expect(listed.sessions[0]?.lineage).toHaveLength(1);
  expect(listed.sessions[0]?.lineage?.[0]).toMatchObject({ kind: "save-as", seq: 2 });
  expect(moved).toEqual([`${docA}->${docB}`]);
  expect(shell.place(opened.place.id)?.document).toBe(docB);
});
