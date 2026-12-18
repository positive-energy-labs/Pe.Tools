/**
 * Scene seam Slice 4: durable pictures and the model state History answers for, each on a real host
 * (`bootSpaceHost`: real HTTP, `pe.db`, durable blob store, disposable `HeavyReadCache` and the
 * built Release `Pe.Space.Runner`) driven by a scripted Revit transport that counts native calls.
 *
 * 1. Fable Case B: a saved picture outlives its disposable bytes. After 40 other pictures evict
 *    them, the saved lookup and the bytes fetch re-project the sealed recipe to the exact digest;
 *    when its evidence is corrupt (or the recipe no longer draws that digest) the saved lookup is a
 *    `missing-picture` gap, never `answered` naming a 404.
 * 2. P1 (`rev-s1-commit-order-newest`): one opening is one Revit clock. A capture read earlier but
 *    committed later never displaces the newer model state.
 * 3. P2 (`rev-s1-saved-other-basis`): a point never serves a saved Space answer from another model
 *    state than its own; earlier points keep theirs.
 */
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { bootSpaceHost, type RosterState } from "./space-host.ts";
import { IDENTITY, type Aabb } from "./space-fixtures.ts";
import {
  DOC,
  FENCE,
  LINK,
  LINK_FENCE,
  LINKED,
  beam,
  hostSource,
  occupiedSnapshot,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const BASIS = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
const BOX: Aabb = { minX: 0, minY: 0, minZ: 0, maxX: 40, maxY: 20, maxZ: 14 };

/** The one link placement at a link revision. */
const linkAt = (revision: number) => ({
  placement: { hostDocumentKey: DOC, linkUniqueId: "inst-a" },
  documentKey: LINK,
  revision: {
    kind: "observed",
    changeRevision: revision,
    version: "lv1",
    opening: LINK_FENCE,
    basis: { key: LINK, source: LINK, fence: LINK_FENCE, revision },
  },
  toHost: IDENTITY,
  availability: "loaded",
  openWorksets: "",
});
const beamPlaced = {
  sourceIndex: 1,
  elements: [
    {
      elementId: 501,
      subjectUniqueId: "beam-shared",
      chunkSha256: beam.ref.sha256,
      outcome: "acquired",
      reason: "none",
    },
  ],
};
/** One capture of `BOX` read by Revit at `observedAt`; the link holds the beam when asked. */
const captureAt = (observedAt: string, linkRevision: number, withBeam: boolean) => ({
  snapshot: snapshotOf({
    token: "s4",
    revision: 9,
    observedAt,
    reach: BOX,
    sources: [hostSource(9), linkAt(linkRevision)] as never,
    placed: withBeam ? [beamPlaced] : [],
    chunks: withBeam ? [beam.ref] : [],
  }),
  chunks: withBeam ? [beam.chunk.bytes] : [],
});
/** A vertical probe through the beam's foot. */
const PROBE = {
  kind: "clearance",
  clearance: {
    polyline: [
      [1, 1, 3],
      [1, 1, 6],
    ],
    widthFt: 1,
    heightFt: 1,
    clearanceFt: 0,
  },
};
/** Fable's picture of the reflected beam, `paddingFt` of context around it. */
const sceneQ = (paddingFt: number) => ({
  kind: "scene",
  scene: {
    focus: [
      {
        documentKey: LINK,
        placement: { hostDocumentKey: DOC, linkUniqueId: "inst-reflected" },
        subjectUniqueId: "beam-shared",
      },
    ],
    contextPaddingFt: paddingFt,
    contextRepresentation: "meshes",
  },
});

/** The roster while the link is loaded at `revision`. */
const linkLoaded = (revision: number): RosterState => ({
  revision: 9,
  links: [{ key: LINK, fence: LINK_FENCE, revision }],
});

async function host(roster: () => RosterState) {
  let pending: unknown = null;
  const live = await bootSpaceHost({
    stateRoot: join(process.env.PE_TEST_HOME_ROOT!, randomUUID()),
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key) => (key === "revit.detail.space-scene" ? pending : null),
    roster,
  });
  return {
    live,
    /** One direct capture, as the web's first capture does it. */
    capture: async (files: { snapshot: unknown; chunks: Uint8Array[] }) => {
      const staged = stage(live.stateDir, files);
      pending = { evidence: { documentKey: DOC, staging: staged.receipt } };
      const res = await live.http(
        "/call",
        { key: "revit.detail.space-scene", request: { elementIds: [1] } },
        human,
        { document: DOC },
      );
      expect(res.status, res.text).toBe(200);
      return res.json.evidence.observationId as string;
    },
    /** A space.query: live (document only), dated, or at a point. */
    ask: async (request: Record<string, unknown>, at?: string) => {
      const before = live.wire.count();
      const res = await live.http(
        "/call",
        { key: "space.query", request },
        human,
        at ? undefined : { document: DOC },
        at ? { "x-pe-history-point": at } : {},
      );
      return { ...res.json, http: res.status, nativeCalls: live.wire.count() - before };
    },
    point: async () => {
      const res = await live.http("/pe/history", { kind: "captured", document: DOC }, human);
      expect(res.status, res.text).toBe(200);
      return res.json.id as string;
    },
    artifact: (id: string) => live.get(`/pe/space/scenes/${id}/artifact`, human),
  };
}
type Host = Awaited<ReturnType<typeof host>>;
/** `roster`: what Revit reports loaded; `occupiedSnapshot`'s link at revision 5 by default. */
const withHost = async (
  run: (h: Host) => Promise<void>,
  roster: () => RosterState = () => LINKED,
) => {
  const h = await host(roster);
  try {
    await run(h);
  } finally {
    await h.live.close();
  }
};
const outcome = (result: any) => [
  result.http,
  result.status,
  result.answer?.verdict ?? result.gap?.kind ?? result.error?.code,
];
const linkRevisionOf = (result: any) =>
  result.provenance?.sources?.find((s: any) => s.placement?.linkUniqueId)?.basis?.revision;

/** Every file under `root` (recursively) whose name starts with `sha256`, outside the cache. */
const durableFiles = (root: string, sha256: string): string[] =>
  readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    if (statSync(path).isDirectory())
      return name === "disposable" || name === "space-staging" ? [] : durableFiles(path, sha256);
    return name.startsWith(sha256) ? [path] : [];
  });
/** Every `pe.db` under `root`. */
const peDbs = (root: string): string[] =>
  readdirSync(root).flatMap((name) => {
    const path = join(root, name);
    return statSync(path).isDirectory() ? peDbs(path) : name === "pe.db" ? [path] : [];
  });

/** Live picture → bytes → sealed point → 40 other pictures evict the disposable bytes. */
const WIDE_REACH: Aabb = { minX: -20, minY: -25, minZ: -15, maxX: 60, maxY: 45, maxZ: 30 };
const sealThenEvict = async (h: Host) => {
  const base = occupiedSnapshot();
  const snapshot = {
    ...base,
    searchedBoxes: [{ ...base.searchedBoxes[0], box: WIDE_REACH }],
  };
  await h.capture({ snapshot, chunks: [beam.chunk.bytes] });
  const first = await h.ask({ documentKey: DOC, question: sceneQ(5) });
  expect(outcome(first)).toEqual([200, "answered", undefined]);
  const digest = first.answer.artifact.id as string;
  const bytes = await h.artifact(digest);
  expect(bytes.status).toBe(200);
  const point = await h.point();
  const others = new Set<string>();
  for (let i = 1; i <= 40; i++) {
    const other = await h.ask({ documentKey: DOC, question: sceneQ(5 + i * 0.25) });
    if (other.answer?.artifact?.id) others.add(other.answer.artifact.id);
  }
  expect(others.size).toBe(40);
  return { digest, bytes: bytes.bytes, point };
};

test("Fable Case B: an evicted saved picture re-projects to its exact digest, bytes and all", async () => {
  await withHost(async (h) => {
    const { digest, bytes, point } = await sealThenEvict(h);
    const saved = await h.ask({ documentKey: DOC, question: sceneQ(5) }, point);
    expect([saved.http, saved.status, saved.selection?.intent, saved.answer?.artifact?.id]).toEqual(
      [200, "answered", "saved", digest],
    );
    expect(saved.nativeCalls).toBe(0);
    const again = await h.artifact(digest);
    expect(again.status).toBe(200);
    expect(Buffer.from(again.bytes).equals(Buffer.from(bytes))).toBe(true);
  });
});

test("Fable Case B: bytes alone (no saved lookup first) re-project after eviction", async () => {
  await withHost(async (h) => {
    const { digest, bytes } = await sealThenEvict(h);
    const fetched = await h.artifact(digest);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(fetched.bytes).equals(Buffer.from(bytes))).toBe(true);
  });
});

test("Fable Case B: corrupt evidence makes an evicted saved picture missing, never a dead digest", async () => {
  await withHost(async (h) => {
    const { digest, point } = await sealThenEvict(h);
    const chunks = durableFiles(h.live.stateDir, beam.ref.sha256);
    expect(chunks.length).toBeGreaterThan(0);
    for (const file of chunks) writeFileSync(file, new Uint8Array(beam.chunk.bytes.byteLength));
    const saved = await h.ask({ documentKey: DOC, question: sceneQ(5) }, point);
    expect([saved.http, saved.status, saved.selection?.intent, saved.gap?.kind]).toEqual([
      200,
      "gap",
      "saved",
      "missing-picture",
    ]);
    expect(saved.answer).toBeNull();
    expect((await h.artifact(digest)).status).toBe(404);
  });
});

test("Fable Case B: a recipe that no longer draws the sealed digest is missing, never another picture", async () => {
  await withHost(async (h) => {
    const { digest, point } = await sealThenEvict(h);
    // The durable recipe now asks for another picture: re-projection succeeds with another digest.
    let tampered = 0;
    for (const file of peDbs(h.live.stateDir)) {
      const db = new DatabaseSync(file);
      try {
        const has = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
          .get();
        if (!has) continue;
        const rows = db
          .prepare("SELECT key, value FROM kv WHERE ns = 'space_picture_recipe' AND key LIKE ?")
          .all(`${digest}|%`) as Array<{ key: string; value: string }>;
        for (const row of rows) {
          const value = row.value.replace('"contextPaddingFt":5,', '"contextPaddingFt":5.125,');
          expect(value).not.toBe(row.value);
          db.prepare("UPDATE kv SET value = ? WHERE ns = 'space_picture_recipe' AND key = ?").run(
            value,
            row.key,
          );
          tampered++;
        }
      } finally {
        db.close();
      }
    }
    expect(tampered).toBe(1);
    const saved = await h.ask({ documentKey: DOC, question: sceneQ(5) }, point);
    expect([saved.status, saved.gap?.kind]).toEqual(["gap", "missing-picture"]);
    expect((await h.artifact(digest)).status).toBe(404);
  });
});

test("P1 rev-s1-commit-order-newest: an earlier read committed later never displaces the newer state", async () => {
  await withHost(
    async (h) => {
      // Link rev 6 (holding the beam) read at 09:00:50; link rev 5 read at 09:00:10, committed after.
      await h.capture(captureAt("2026-12-17T09:00:50.000Z", 6, true));
      await h.capture(captureAt("2026-12-17T09:00:10.000Z", 5, false));
      const live = await h.ask({ documentKey: DOC, question: PROBE });
      expect([...outcome(live), live.nativeCalls, linkRevisionOf(live)]).toEqual([
        200,
        "answered",
        "full-blocked",
        0,
        6,
      ]);
      const dated = await h.ask({ documentKey: DOC, basis: BASIS, question: PROBE });
      expect([...outcome(dated), linkRevisionOf(dated)]).toEqual([
        200,
        "answered",
        "full-blocked",
        6,
      ]);
      // The point is sealed at the same model state.
      const point = await h.point();
      const atPoint = await h.ask({ documentKey: DOC, intent: "analysis", question: PROBE }, point);
      expect([...outcome(atPoint), linkRevisionOf(atPoint)]).toEqual([
        200,
        "answered",
        "full-blocked",
        6,
      ]);
    },
    () => linkLoaded(6),
  );
});

test("P2 rev-s1-saved-other-basis: a point never serves another model state's saved answer", async () => {
  let link = 5;
  await withHost(
    async (h) => {
      await h.capture(captureAt("2026-12-17T09:00:10.000Z", 5, false));
      const a = await h.ask({ documentKey: DOC, question: PROBE });
      expect([...outcome(a), linkRevisionOf(a)]).toEqual([200, "answered", "full-clear", 5]);
      const p1 = await h.point();
      // Revit reports the link at 6 (the host revision stands), then it is captured there.
      link = 6;
      await h.live.rosterChanged();
      await h.capture(captureAt("2026-12-17T09:00:50.000Z", 6, true));
      const p2 = await h.point();

      const savedAtP1 = await h.ask({ documentKey: DOC, intent: "saved", question: PROBE }, p1);
      expect([
        ...outcome(savedAtP1),
        savedAtP1.selection?.intent,
        linkRevisionOf(savedAtP1),
      ]).toEqual([200, "answered", "full-clear", "saved", 5]);
      const savedAtP2 = await h.ask({ documentKey: DOC, intent: "saved", question: PROBE }, p2);
      expect([savedAtP2.http, savedAtP2.error?.code]).toEqual([409, "history.unavailable"]);
      for (const intent of ["analysis", undefined]) {
        const atP2 = await h.ask({ documentKey: DOC, intent, question: PROBE }, p2);
        expect([...outcome(atP2), atP2.selection?.intent, linkRevisionOf(atP2)]).toEqual([
          200,
          "answered",
          "full-blocked",
          "analysis",
          6,
        ]);
      }
    },
    () => linkLoaded(link),
  );
});
