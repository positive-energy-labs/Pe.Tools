/**
 * J5 · Revisit a sync, end to end on a real desktop host (real `pe.db`, CAS, HTTP and MCP doors, the
 * real built `Pe.Space.Runner`) over a scripted Revit transport that counts every exchange.
 *
 * 1. Three syncs are spooled while the host is down; the host imports them. A fourth, whose Revit
 *    died before its capture (settled as failed by the next Revit), appears after the next boot as a
 *    gap row.
 * 2. Live: a Space capture is taken at each sync's exact After basis through the real staging handoff.
 * 3. Revit closed, host restarted: the Timeline (MCP `pe_read`) shows the three syncs, each joined to
 *    exactly its own observation; `document.sync.compare` names the moved wall; and a new question
 *    through `space.query` at the middle sync's After basis replays that capture, identical to direct
 *    `Pe.Space.Replay`, with zero Revit exchanges.
 */
import { documentKeySchema } from "@pe/host-contracts/agent";
import { SpaceRunner } from "@pe/host-core";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test } from "vite-plus/test";
import { desktopSpaceRunnerLayer } from "../src/local/index.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { contentIdOf } from "../src/sync-digest.ts";
import { settle } from "./effect-test.ts";
import { bootSpaceHost } from "./space-host.ts";
import { IDENTITY, RUNNER_BINARY, encodeSolidBoxChunk, type Aabb } from "./space-fixtures.ts";

const DOC = documentKeySchema.parse("doc-sync-revisit");
const FENCE = { incarnationId: "inc-sync", openId: "open-sync-1", keyEpoch: 1 };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const basis = (revision: number) => ({ key: DOC, source: DOC, fence: FENCE, revision });
const REACH: Aabb = { minX: 0, minY: -5, minZ: 0, maxX: 40, maxY: 25, maxZ: 14 };

/** Host-only snapshot as Newtonsoft writes C# `SpaceObservationSnapshot`. */
const snapshotOf = (revision: number, observedAt: string, withBeam: boolean) => {
  const source = {
    placement: { hostDocumentKey: DOC },
    documentKey: DOC,
    revision: {
      kind: "observed",
      changeRevision: revision,
      version: "v1",
      opening: FENCE,
      basis: basis(revision),
    },
    toHost: IDENTITY,
    availability: "loaded",
    openWorksets: "",
  };
  return {
    schemaVersion: 1,
    observationId: "producer",
    observedAt,
    ruleVersion: "space-replay/1",
    frame: "host-internal-ft",
    basis: {
      hostDocumentKey: DOC,
      fence: FENCE,
      revision,
      sources: [source],
    },
    searches: [
      {
        boxes: [REACH],
        detail: "mesh",
        rules: {
          sources: ["Host"],
          categories: [],
          kinds: ["Solid", "Mesh"],
          layers: [],
          exclusions: [],
          acquisitionRequested: true,
        },
        omissions: [],
      },
    ],
    coverage: [],
    sources: [
      {
        sourceIndex: 0,
        kind: "Host",
        placement: source.placement,
        documentKey: DOC,
        elements: withBeam
          ? [
              {
                elementId: 501,
                subjectUniqueId: "beam-mid",
                chunkSha256: beam.ref.sha256,
                outcome: "acquired",
                reason: "none",
              },
            ]
          : [],
      },
    ],
    chunks: withBeam ? [beam.ref] : [],
  };
};
// A beam across the corridor, present only in the middle sync's capture.
const beam = encodeSolidBoxChunk({
  docKey: DOC,
  elementId: 501,
  uniqueId: "beam-mid",
  category: "Structural Framing",
  box: { minX: 15, minY: 0, minZ: 0, maxX: 16, maxY: 20, maxZ: 14 },
});
const ROUTE = {
  corridor: [0, 0, 0.5, 32, 20, 11.5],
  from: { point: [2, 10, 6], direction: [1, 0, 0], leadFt: 1 },
  to: { point: [30, 10, 6], direction: [-1, 0, 0], leadFt: 1 },
  widthFt: 1,
  heightFt: 1,
  clearanceFt: 0.167,
  cellFt: 0.25,
  maxOptions: 1,
};
const withoutTimings = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutTimings)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !/(^ms$|Ms$)/.test(k))
            .map(([k, v]) => [k, withoutTimings(v)]),
        )
      : value;

/** What C# `SpaceStaging` writes under `<state>/cache/space-staging/<token>/`. */
function stage(stateDir: string, snapshot: object, chunks: Uint8Array[]) {
  const token = randomUUID().replaceAll("-", "");
  const folder = join(stateDir, "cache", "space-staging", token);
  mkdirSync(join(folder, "chunks"), { recursive: true });
  const file = (path: string, bytes: Uint8Array) => {
    writeFileSync(join(folder, path), bytes);
    return { sha256: sha(bytes), byteLength: bytes.byteLength };
  };
  const snapshotBytes = new TextEncoder().encode(
    JSON.stringify({ ...snapshot, observationId: token }),
  );
  return {
    token,
    snapshot: file("snapshot.json", snapshotBytes),
    chunks: chunks.map((c) => file(join("chunks", `${sha(c)}.pesg`), c)),
  };
}

/** One sync as C# `SyncDigestStore` spools it: occurrence, physical digest, capture outcome. */
function spoolSync(stateDir: string, revision: number, at: string, wallX: number) {
  const root = join(stateDir, "cache", "sync-spool");
  mkdirSync(root, { recursive: true });
  const id = randomUUID();
  const digest = {
    documentKey: DOC,
    title: "Central",
    documentVersionGuid: randomUUID(),
    numberOfSaves: revision,
    hasUnsavedChanges: false,
    rows: [
      {
        elementId: 101,
        uniqueId: "wall-uid-101",
        versionGuid:
          wallX === 0
            ? "11111111-1111-1111-1111-111111111111"
            : "33333333-3333-3333-3333-333333333333",
        categoryId: -2000011,
        box: { minX: wallX, minY: 0, minZ: 0, maxX: wallX + 10, maxY: 0.5, maxZ: 10 },
      },
    ],
    scope: "physical-v1",
    source: DOC,
    schemaVersion: 2 as const,
  };
  const bytes = gzipSync(JSON.stringify(digest));
  writeFileSync(join(root, `${id}.digest.json.gz`), bytes);
  writeFileSync(
    join(root, `${id}.sync.json`),
    JSON.stringify({
      id,
      at,
      before: basis(revision - 1),
      after: basis(revision),
      status: "succeeded",
      synchronizer: "kait",
      gaps: [],
      writer: { pid: 4242, startedAt: "2026-12-16T08:00:00.000Z" },
      schema: "pe.sync-occurrence/1",
    }),
  );
  writeFileSync(
    join(root, `${id}.capture.json`),
    JSON.stringify({
      id,
      outcome: "captured",
      scope: "physical-v1",
      contentId: contentIdOf(digest),
      sha256: sha(bytes),
      sizeBytes: bytes.byteLength,
      rows: 1,
      collectMs: 9,
      schema: "pe.sync-capture/1",
    }),
  );
  return id;
}

test("syncs spooled while the host was down appear after boot; a new Space question replays at the middle sync with Revit closed", async () => {
  expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
  const stateRoot = join(tmpdir(), `pe-sync-revisit-${randomUUID()}`);
  const stateDir = join(stateRoot, "state");
  const human = mintContext({ kind: "human", via: "local" });
  const at = (minute: number) => `2026-12-16T10:0${minute}:00.000Z`;
  // 1. Host down: Revit spools three syncs. The middle one moved the wall.
  const syncs = [
    spoolSync(stateDir, 7, at(1), 0),
    spoolSync(stateDir, 8, at(3), 3),
    spoolSync(stateDir, 9, at(5), 0),
  ];
  const observations: string[] = [];
  try {
    let pendingReply: unknown = null;
    const live = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: true,
      reply: (key) => (key.startsWith("revit.detail.space-") ? pendingReply : null),
    });
    try {
      // 2. A Space capture at each sync's exact After basis, an hour after the sync.
      for (const [i, revision] of [7, 8, 9].entries()) {
        const middle = revision === 8;
        const staged = stage(
          stateDir,
          snapshotOf(revision, `2026-12-16T11:0${i}:00Z`, middle),
          middle ? [beam.chunk.bytes] : [],
        );
        pendingReply = {
          evidence: {
            documentKey: DOC,
            staging: { token: staged.token, snapshot: staged.snapshot, chunks: staged.chunks },
          },
        };
        const answer = await live.http(
          "/call",
          { key: "revit.detail.space-scene", request: { elementIds: [1] } },
          human,
          {
            document: DOC,
          },
        );
        expect(answer.status, answer.text).toBe(200);
        observations.push(answer.json.evidence.observationId);
      }
      expect(
        readdirSync(join(stateDir, "cache", "sync-spool")),
        "boot imported and emptied the spool",
      ).toEqual([]);
    } finally {
      await live.close();
    }

    // Host down again; Revit's last sync spooled one more and Revit died before its capture. The next
    // Revit found that writer process gone and settled the capture as failed (C# `SettleAbandoned`).
    const last = spoolSync(stateDir, 10, at(7), 0);
    rmSync(join(stateDir, "cache", "sync-spool", `${last}.digest.json.gz`));
    writeFileSync(
      join(stateDir, "cache", "sync-spool", `${last}.capture.json`),
      JSON.stringify({
        id: last,
        outcome: "failed",
        reason: "Revit process 4242 exited before writing this sync's capture.",
        schema: "pe.sync-capture/1",
      }),
    );

    // 3. Revit closed, host restarted over the same pe.db and CAS: only the boot scan can import it.
    const offline = await bootSpaceHost({
      stateRoot,
      doc: DOC,
      fence: FENCE,
      sessions: false,
      reply: () => null,
    });
    try {
      // The same door the web Timeline reads through.
      const read = await offline.http(
        "/pe/reads/value",
        { read: "shell.timeline", args: { document: DOC } },
        human,
      );
      expect(read.status, read.text).toBe(200);
      const timeline = read.json.value as { events: Array<Record<string, any>> };
      const rows = timeline.events.filter((e) => e.kind === "document-sync");
      expect(rows.map((r) => r.source.id)).toEqual([...syncs, last]);
      expect(rows.map((r) => r.target.observations)).toEqual([
        ...observations.map((id) => [id]),
        [],
      ]);
      expect(rows.map((r) => r.label)).toEqual([
        "Sync succeeded · first retained capture · by kait",
        "Sync succeeded · content changed since the previous capture · by kait",
        "Sync succeeded · content changed since the previous capture · by kait",
        "Sync succeeded · gap · capture failed · by kait",
      ]);

      const compared = await offline.http(
        "/call",
        { key: "document.sync.compare", request: { before: syncs[0], after: syncs[1] } },
        human,
      );
      expect(compared.status, compared.text).toBe(200);
      expect(compared.json).toMatchObject({
        status: "compared",
        afterSource: DOC,
        moved: [{ uniqueId: "wall-uid-101", elementId: 101 }],
        arrived: [],
        departed: [],
      });

      const middle = rows[1]!.target.after;
      expect(middle).toEqual(basis(8));
      const question = { kind: "route", route: ROUTE };
      const got = await offline.http(
        "/call",
        { key: "space.query", request: { basis: middle, question } },
        human,
      );
      expect(got.status, got.text).toBe(200);
      expect(got.json.liveSession).toBeNull();
      expect(got.json.provenance).toMatchObject({
        observationId: observations[1],
        basis: basis(8),
      });
      const want = (await settle(
        Effect.gen(function* () {
          return yield* (yield* SpaceRunner).replay({
            request: {
              schemaVersion: 1,
              snapshot: {
                ...snapshotOf(8, "2026-12-16T11:01:00Z", true),
                observationId: observations[1],
              },
              question,
            },
            chunks: [beam.chunk],
          });
        }).pipe(
          Effect.provide(desktopSpaceRunnerLayer({ command: { executable: RUNNER_BINARY } })),
        ),
      )) as Record<string, any>;
      expect(got.json.status).toBe(want.status);
      expect(withoutTimings(got.json.answer ?? got.json.gap)).toEqual(
        withoutTimings(want.route ?? want.gap),
      );
      // The answer differs from the neighbouring syncs' captures: the beam is only at the middle basis.
      const later = await offline.http(
        "/call",
        { key: "space.query", request: { basis: basis(9), question } },
        human,
      );
      expect(later.json.provenance.observationId).toBe(observations[2]);
      expect(withoutTimings(later.json.answer)).not.toEqual(withoutTimings(got.json.answer));
      expect(offline.wire.count(), "Revit closed: no exchange").toBe(0);

      // Anonymous timeline reads omit design history. Named callers see the same saved events.
      const point = await offline.http("/pe/history", { kind: "captured", document: DOC }, human);
      expect(point.status, point.text).toBe(200);
      const fork = await offline.http(
        "/pe/alternatives",
        { document: DOC, point: point.json.id, name: "A", pins: [] },
        human,
      );
      expect(fork.status, fork.text).toBe(200);
      const kindsFor = async (caller: ReturnType<typeof mintContext>) => {
        const res = await offline.http(
          "/pe/reads/value",
          { read: "shell.timeline", args: { document: DOC } },
          caller,
        );
        expect(res.status, res.text).toBe(200);
        return (res.json.value.events as Array<{ kind: string }>).map((e) => e.kind);
      };
      const design = ["history-point", "alternative-fork", "alternative-adopted", "crossing-pin"];
      // Positive control: a person here sees the design history beside the syncs.
      expect(await kindsFor(human)).toEqual(
        expect.arrayContaining(["history-point", "alternative-fork", "document-sync"]),
      );
      const remote = mintContext({ kind: "human", via: "tailnet" });
      const anonymous = mintContext({ kind: "anonymous" });
      try {
        expect(await kindsFor(remote)).toEqual(await kindsFor(human));
        const kinds = await kindsFor(anonymous);
        expect(kinds.filter((kind) => design.includes(kind))).toEqual([]);
        expect(kinds).toContain("document-sync");
        for (const [key, request] of [
          ["decision.compare", { document: DOC, left: { kind: "live" }, right: { kind: "live" } }],
          ["document.sync.impact", { document: DOC, before: syncs[0], after: syncs[1] }],
        ] as const) {
          const res = await offline.http("/call", { key, request }, anonymous);
          expect([res.status, res.json.error?.code], res.text).toEqual([401, "context.missing"]);
        }
      } finally {
        retireContext(remote);
        retireContext(anonymous);
      }
    } finally {
      await offline.close();
    }
  } finally {
    retireContext(human);
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);
