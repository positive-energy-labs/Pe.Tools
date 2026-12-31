import { bindWork } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { documentFreshnessVersion, RhvacError, RhvacRunner, sha256Hex } from "@pe/host-core";
import { CaptureKinds } from "@pe/host-internal/kept-captures";
import { localOperations } from "@pe/rooms/contract/local-operations";
import {
  takeoffCaptureSchema,
  takeoffEditKey,
  takeoffSnapshotSchema,
} from "@pe/rooms/contract/takeoffs";
import { Context, Effect, Layer, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { DesktopBlobStore } from "../src/local/blob-store.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootHost, DOC_FENCE, DOC_KEY, jsonReply, rawHttp, SESSION_ID } from "./action-host.ts";
import { settle } from "./effect-test.ts";

const ROOM_ID = "room-101";
const PEOPLE_KEY = takeoffEditKey(ROOM_ID, "people");
const FILE_IDENTITY = {
  fileName: "sample.r10",
  projectTitle: "Hospital",
  clientName: "",
  stamp: "0123456789abcdef",
};
const TABLES = {
  Room: {
    rows: [
      {
        Identifier: 101,
        Number: 1,
        Description: "Office",
        SystemNumber: 1,
        ZoneNumber: 1,
        Length: 100,
        Width: 1,
        Height: 8,
        PeopleNumber: 2,
        LightingWatts: 0,
        EquipmentSensible: 0,
        EquipmentLatent: 0,
        VentilationCFM: 0,
        FloorLength: null,
        RoofLength: null,
        WallLength: null,
        GlassWidth: null,
        DoorWidth: null,
      },
    ],
  },
  System: { rows: [{ Number: 1, Description: "System 1" }] },
};
const TARGET = { kind: "document", key: DOC_KEY, fence: DOC_FENCE, session: SESSION_ID };

async function writeSync(typed: number, proposed: number | null) {
  const sent: { identifier: number; people: number }[][] = [];
  const versionOf = (input: unknown) =>
    sha256Hex(
      readFileSync(Schema.decodeUnknownSync(localOperations["rhvac.open"].request)(input).path),
    );
  const rhvacRunner = Layer.succeed(RhvacRunner, {
    run: ({ op, input }) =>
      Effect.try({
        try: () => {
          if (op === "hash") return versionOf(input);
          if (op === "inspect")
            return { schemaVersion: 1, source: { sha256: versionOf(input) }, tables: TABLES };
          if (op === "sync") {
            const request = Schema.decodeUnknownSync(localOperations["rhvac.sync"].request)(input);
            sent.push(request.updates.map(({ identifier, people }) => ({ identifier, people })));
            const prior = readFileSync(request.targetPath);
            writeFileSync(request.targetPath + ".backup", prior);
            writeFileSync(request.targetPath, JSON.stringify(request.updates));
            return {
              targetPath: request.targetPath,
              backupPath: request.targetPath + ".backup",
              swapped: true,
              fileIdentity: FILE_IDENTITY,
              systems: [],
              insertedRooms: [],
              updated: request.updates.length,
              seedRoom: { identifier: 1, action: "deleted", reason: "untouched" },
              assemblyFallbacks: [],
              roomsBefore: 1,
              roomsAfter: 1,
              log: "saved",
            };
          }
          throw Error(`Unexpected RHVAC operation ${op}`);
        },
        catch: (error) => new RhvacError({ op, code: "failed", message: String(error) }),
      }),
  });
  const host = await bootHost({
    rhvacRunner,
    exchange: (_session, request) => {
      const { requestId, key, target } = JSON.parse(request.body || "{}");
      if (key === "takeoffs.record-replacements")
        return jsonReply({
          requestId,
          key,
          verdict: "ok",
          touched: { kind: "none" },
          ranOn: target,
          result: { regions: null, registry: null },
        });
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  const person = mintContext({ kind: "human", via: "local" });
  const run = { thread: "takeoffs-pea", turn: "takeoffs-pea-1" };
  await settle(host.runs.open(run, [], false));
  const pea = mintContext({
    kind: "pea",
    context: "takeoffs-pea",
    thread: run.thread,
    run,
    root: run,
  });
  try {
    const file = join(host.isolatedRoot, "sample.r10");
    writeFileSync(file, "before");
    const kept = new CaptureKinds({
      db: host.authorityDb,
      blobs: Context.get(host.services, DesktopBlobStore),
      roster: host.fleet.roster,
      run: settle,
    });
    const open = (await settle(host.fleet.roster)).documents[0]!;
    const capturedAt = new Date().toISOString();
    const lane = { view: "view-level-1", label: "Level 1", replayPath: null };
    const capture = await settle(
      kept.of("takeoff", takeoffCaptureSchema).acquire(
        { ...open.act, version: documentFreshnessVersion(open) },
        Effect.succeed({
          provenance: { kind: "live", target: open.act },
          capturedAt,
          snapshot: takeoffSnapshotSchema.parse({
            reading: { at: "C:/models/Hospital.rvt", version: null, observedAt: capturedAt },
            world: {
              docName: "Hospital",
              r10Path: file,
              lanes: [lane],
              systems: [],
              zones: [
                {
                  zone: {
                    guid: "zone-1",
                    elementId: 1,
                    key: "zone-1",
                    ordinal: 1,
                    lane,
                    color: "",
                    loops: [],
                    declaredSqft: 100,
                    bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
                  },
                  stage: "synced",
                  tags: ["System 1"],
                  name: "Floor",
                  driftSqft: 0,
                  residues: [],
                  runs: [],
                  heldSqft: 0,
                  rooms: [
                    {
                      guid: ROOM_ID,
                      elementId: 101,
                      name: "Office",
                      type: "office",
                      sqft: 100,
                      ceilingFt: 8,
                      label: [5, 5],
                      flags: [],
                      analysis: { state: "current" },
                      outer: null,
                      holes: [],
                      data: null,
                      provenance: { runId: "run", sourceRoomId: ROOM_ID, sourceSqft: 100 },
                      r10: {
                        identifier: 101,
                        fileIdentity: "sample.r10#0123456789abcdef",
                        syncedAt: capturedAt,
                        lastSyncedSqft: 100,
                      },
                    },
                  ],
                },
              ],
            },
            zoneFrs: [],
            regionsByZone: {},
          }),
        }),
      ),
    );
    const headersOf = (by: typeof person) => ({
      "content-type": "application/json",
      [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
      [HOST_CONTEXT_HEADER]: reveal(by),
    });
    const post = (path: string, body: unknown, by = person) =>
      rawHttp(host.baseUrl + path, {
        method: "POST",
        headers: headersOf(by),
        body: JSON.stringify(body),
      });
    const at = `?target=${encodeURIComponent(DOC_KEY)}`;
    const view = async () =>
      JSON.parse(
        (
          await rawHttp(`${host.baseUrl}/pe/route-state/takeoffs${at}`, {
            headers: headersOf(person),
          })
        ).text,
      );
    const stage = async (label: string, patches: unknown, by = person) => {
      const staged = await post(
        `/pe/route-state/takeoffs/apply${at}`,
        {
          expectedRevision: (await view()).revision,
          press: randomUUID(),
          label,
          patches,
        },
        by,
      );
      expect(staged.status, staged.text).toBe(200);
    };
    await stage("Prepare sync", [
      {
        path: ["writeIntent", "takeoffs.sync", "edit"],
        value: {
          value: {
            path: file,
            captureId: capture.id,
            zones: ["zone-1"],
            fileVersion: sha256Hex(readFileSync(file)),
          },
        },
      },
      { path: ["edits", PEOPLE_KEY, "edit"], value: { value: typed } },
    ]);
    if (proposed !== null)
      await stage(
        "Propose people",
        [{ path: ["edits", PEOPLE_KEY, "edit"], value: { value: proposed } }],
        pea,
      );
    const before = (await view()).doc.edits[PEOPLE_KEY];
    const act = async (key: string, extra: object = {}) => {
      const { revision } = await view();
      const id = randomUUID();
      const response = await post("/actions", {
        id,
        key,
        target: TARGET,
        input: { work: { key: bindWork("takeoffs", DOC_KEY), revision }, ...extra },
      });
      if (response.status !== 202)
        return {
          id,
          state: "refused",
          error: response.text,
          suggestionsWaiting: undefined as number | undefined,
        };
      const receipt = await settle(host.journal.wait(id));
      return {
        id,
        state: receipt.state,
        error: "error" in receipt ? receipt.error : "",
        suggestionsWaiting: receipt.suggestionsWaiting,
      };
    };
    const preview = await act("takeoffs.sync.preview");
    const write = await act(
      "takeoffs.sync",
      preview.state === "succeeded" ? { previewRef: preview.id } : {},
    );
    const firstSent = [...sent];
    const afterRefusal = (await view()).doc.edits[PEOPLE_KEY];
    let afterReject: Awaited<ReturnType<typeof act>> | null = null;
    if (proposed !== null) {
      await stage("Keep typed people", [
        { path: ["edits", PEOPLE_KEY, "edit"], value: { value: typed } },
      ]);
      const nextPreview = await act("takeoffs.sync.preview");
      expect(nextPreview, nextPreview.error).toMatchObject({ state: "succeeded" });
      afterReject = await act("takeoffs.sync", { previewRef: nextPreview.id });
    }
    return {
      firstSent,
      sent,
      preview,
      write,
      afterReject,
      cell: before,
      afterRefusal,
    };
  } finally {
    retireContext(person);
    retireContext(pea);
    await host.close();
  }
}

test("a typed room edit goes straight into the update takeoffs.sync sends to RHVAC", async () => {
  const typed = await writeSync(6, null);
  expect(typed.sent, JSON.stringify(typed, null, 2)).toEqual([[{ identifier: 101, people: 6 }]]);
});

test("Pea's unreviewed room edit over a typed one does not block takeoffs.sync, sends the typed update, and leaves Pea's suggestion waiting", async () => {
  const typed = await writeSync(6, null);
  const covered = await writeSync(6, 9);
  const shown = JSON.stringify({ typed, covered }, null, 2);
  expect(typed.sent, shown).toEqual([[{ identifier: 101, people: 6 }]]);
  expect(covered.cell, shown).toMatchObject({
    edit: { value: 6, by: "human" },
    suggestion: { value: 9, by: "pea" },
  });
  expect(covered.cell?.suggestion?.acceptedBy, shown).toBeUndefined();
  expect(covered.preview, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(covered.write, shown).toMatchObject({ state: "succeeded", suggestionsWaiting: 1 });
  expect(covered.firstSent, shown).toEqual(typed.sent);
  expect(covered.afterRefusal?.edit).toBeUndefined();
  expect(covered.afterRefusal?.suggestion, shown).toMatchObject({
    value: 9,
    by: "pea",
  });
  expect(covered.afterReject, shown).toMatchObject({ state: "succeeded" });
});
