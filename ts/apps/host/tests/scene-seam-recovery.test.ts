/** Review RX, RD/RD2 and RC through real HTTP, durable SQLite and the Release Space runner. */
import { spaceElementKey } from "@pe/host-contracts/agent";
import { createCasStore } from "@pe/host-internal/cas";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { IDENTITY, encodeSolidBoxChunk } from "./space-fixtures.ts";
import { bootSpaceHost } from "./space-host.ts";
import {
  DOC,
  FENCE,
  LINK,
  beam,
  hostSource,
  linkPlacement,
  linkSource,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const basis = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
const placement = { hostDocumentKey: DOC, linkUniqueId: "inst-a" };
const subjectUniqueId = "beam-shared";
const subject = { documentKey: LINK, placement, subjectUniqueId };
const hostBox = { minX: 0, minY: 0, minZ: 5.5, maxX: 1, maxY: 20, maxZ: 12 };
const padded = { minX: -5, minY: -5, minZ: 0.5, maxX: 6, maxY: 25, maxZ: 17 };
const reach = { minX: -20, minY: -25, minZ: -15, maxX: 60, maxY: 45, maxZ: 30 };
const picture = {
  kind: "scene",
  scene: { focus: [subject], contextPaddingFt: 5, contextRepresentation: "meshes" },
};
const path = [
  [0.5, 1, 3],
  [0.5, 1, 6],
];
const clearance = { widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 };
const sweep = { kind: "clearance", clearance: { ...clearance, polyline: path } };
const pin = (scene: string, selection: unknown) => ({
  selection,
  scene,
  path,
  subject: spaceElementKey({
    hostDocumentKey: DOC,
    linkInstanceUniqueId: "inst-a",
    uniqueId: subjectUniqueId,
  }),
  stationFt: 1.5,
  section: { kind: "plane", axis: "x", offset: 3, keep: "below" },
  camera: { kind: "orbit", pivot: [3, 1, 4], yaw: 0, elev: 0, zoom: 1 },
  measurement: { derive: "clearance", clearance },
  omissions: [],
});

function files(minute: number, geometry: typeof beam | "outline" | null = beam, elementId = 501) {
  const mesh = geometry === "outline" ? null : geometry;
  const snapshot = snapshotOf({
    token: "capture",
    revision: 9,
    observedAt: new Date(Date.UTC(2026, 11, 17, 9, minute)).toISOString(),
    reach,
    sources: [hostSource(9), linkSource("inst-a", IDENTITY)],
    placed: geometry
      ? [
          {
            sourceIndex: 1,
            elements: [
              {
                elementId,
                subjectUniqueId: mesh?.ref.key.uniqueId ?? subjectUniqueId,
                ...(mesh
                  ? { chunkSha256: mesh.ref.sha256, outcome: "acquired", reason: "none" }
                  : { hostBox, outcome: "approximate", reason: "unsupported" }),
              },
            ],
          },
        ]
      : [],
    chunks: mesh ? [mesh.ref] : [],
  });
  if (geometry === "outline") {
    snapshot.searchedBoxes[0]!.detail = "outline";
    snapshot.searchedBoxes[0]!.rules.acquisitionRequested = false;
  }
  return { snapshot, chunks: mesh ? [mesh.chunk.bytes] : [] };
}

const root = () => join(process.env.PE_TEST_HOME_ROOT!, randomUUID());
async function boot(stateRoot: string) {
  let pending: ReturnType<typeof files> | undefined;
  const requests: unknown[] = [];
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    // The link every capture here reads (`linkSource`) is loaded at revision 5 as `inst-a`.
    roster: () => ({ revision: 9, links: [linkPlacement("inst-a", IDENTITY)] }),
    reply: (key, request) => {
      if (key !== "revit.detail.space-scene") return null;
      if (!pending) requests.push(request);
      const staged = stage(host.stateDir, pending ?? files(10 + requests.length));
      pending = undefined;
      return { evidence: { documentKey: DOC, staging: staged.receipt } };
    },
  });
  const call = async (key: string, request: unknown) => {
    const res = await host.http("/call", { key, request }, human, { document: DOC });
    expect(res.status, res.text).toBe(200);
    return res.json;
  };
  return {
    ...host,
    requests,
    capture: async (data: ReturnType<typeof files>) => {
      pending = data;
      return (await call("revit.detail.space-scene", { bounds: reach })).evidence
        .observationId as string;
    },
    ask: (question: unknown, selection = {}) =>
      call("space.query", { documentKey: DOC, ...selection, question }),
    save: async (scene: string, selection: unknown, status = 200) => {
      const res = await host.http("/pe/space/pins", pin(scene, selection), human);
      expect(res.status, res.text).toBe(status);
      return res.json;
    },
  };
}

test.each(["zero", "outline"])(
  "linked focus with %s evidence acquires once and becomes exact",
  async (start) => {
    const h = await boot(root());
    try {
      if (start === "outline") {
        await h.capture(files(1, "outline"));
        const dated = await h.ask(picture, { basis });
        expect(dated.gap.kind).toBe("outside-reach");
        expect.soft(dated.gap.neededBox).toEqual(padded);
        expect(h.requests).toHaveLength(0);
      }
      const result = await h.ask(picture);
      expect(h.requests, JSON.stringify(result.gap)).toHaveLength(1);
      expect(h.requests[0]).toMatchObject({
        contextRepresentation: "meshes",
        linkedFocus: [subject],
        ...(start === "outline" && { bounds: padded }),
      });
      expect(h.requests[0]).not.toHaveProperty("uniqueIds");
      expect(result.answer.artifact.scene.completeness.class).toBe("exact");
      expect((await h.ask(picture)).status).toBe("answered");
      expect(h.requests).toHaveLength(1);
    } finally {
      await h.close();
    }
  },
);

test("one capture then two at one basis pin the exact picture and sweep after eviction and restart", async () => {
  const stateRoot = root();
  let h = await boot(stateRoot);
  try {
    const first = await h.capture(files(1));
    const single = await h.ask(picture, { basis });
    await h.save(single.answer.artifact.id, { basis, observationIds: [first] });
    const second = await h.capture(files(2, null));
    const composed = await h.ask(picture, { basis });
    const scene = composed.answer.artifact.id;
    expect(composed.provenance.observationIds).toEqual([first, second].sort());
    const selection = { basis, observationIds: composed.provenance.observationIds };
    // Only the older capture has the focus and obstruction. The newer alone is clear.
    expect((await h.ask(sweep, { observationId: second })).answer.verdict).toBe("full-clear");
    const third = await h.capture(files(3, null));
    const swept = await h.ask(sweep, selection);
    expect(swept.provenance).toEqual(composed.provenance);
    expect(swept.answer.verdict).toBe("full-blocked");
    await h.save(scene, { basis, observationIds: [first, third] }, 409);
    await h.save(scene, { basis, observationIds: [first, first] }, 400);
    await h.close();
    const cache = join(stateRoot, "state", "disposable");
    expect(createCasStore(cache).has(scene)).toBe(true);
    rmSync(cache, { recursive: true });
    rmSync(join(stateRoot, "state", "cache.db"));
    h = await boot(stateRoot);
    const saved = await h.save(scene, selection);
    expect(saved.measurement.verdict).toBe("full-blocked");
    expect(saved.selection).toEqual(selection);
    await h.close();
    h = await boot(stateRoot);
    const read = await h.get(`/pe/space/pins/${saved.id}`, human);
    expect(read.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(read.bytes))).toEqual({ pin: saved, gaps: [] });
    expect((await h.ask(sweep, saved.selection)).provenance).toEqual(composed.provenance);
    expect(h.requests).toHaveLength(0);
  } finally {
    await h.close();
  }
});

const changedBeam = () =>
  files(
    2,
    encodeSolidBoxChunk({
      docKey: LINK,
      elementId: 501,
      uniqueId: subjectUniqueId,
      category: "Structural Framing",
      box: { ...hostBox, maxX: 1.5 },
    }),
  );

test("conflicting geometry stays a dated gap but a live sweep recaptures once", async () => {
  const stateRoot = root();
  let h = await boot(stateRoot);
  try {
    const first = await h.capture(files(1));
    const second = await h.capture(changedBeam());
    const dated = await h.ask(sweep, { basis });
    expect(dated.gap.kind).toBe("invalid-snapshot");
    expect(dated.gap.reason).toMatch(/conflicting chunk/i);
    expect(h.requests).toHaveLength(0);
    const point = await h.http("/pe/history", { kind: "captured", document: DOC }, human);
    expect(point.status, point.text).toBe(200);
    const live = await h.ask(sweep);
    expect(h.requests, JSON.stringify(live.gap)).toHaveLength(1);
    expect(live.answer.verdict).toBe("full-blocked");
    expect(live.provenance.observationIds).toHaveLength(1);
    expect([first, second]).not.toContain(live.provenance.observationId);
    expect((await h.ask(sweep)).provenance).toEqual(live.provenance);
    expect(h.requests).toHaveLength(1);
    await h.close();
    h = await boot(stateRoot);
    const before = await h.http(
      "/call",
      { key: "space.query", request: { documentKey: DOC, question: sweep, intent: "analysis" } },
      human,
      undefined,
      { "x-pe-history-point": point.json.id },
    );
    expect(before.status, before.text).toBe(200);
    expect(before.json.gap.kind).toBe("invalid-snapshot");
    const exact = await h.ask(sweep, { observationIds: [first, second] });
    expect(exact.gap.kind).toBe("invalid-snapshot");
    expect((await h.ask(sweep)).provenance).toEqual(live.provenance);
    expect(h.requests).toHaveLength(0);
  } finally {
    await h.close();
  }
});

test("a conflicting element identity is not a digest conflict and never triggers acquisition", async () => {
  const h = await boot(root());
  try {
    await h.capture(files(1));
    const other = files(0, "outline");
    Object.assign(other.snapshot.sources[1]!.elements[0]!, { elementId: 502 });
    await h.capture(other);
    const live = await h.ask(sweep);
    expect(live.gap.kind).toBe("invalid-snapshot");
    expect(live.gap.reason).toMatch(/conflicting elementid/i);
    expect(h.requests).toHaveLength(0);
    // A digest conflict encountered first must not mask this identity error.
    await h.capture(changedBeam());
    const mixed = await h.ask(sweep);
    expect(mixed.gap.reason).toMatch(/conflicting elementid/i);
    expect(h.requests).toHaveLength(0);
  } finally {
    await h.close();
  }
});

test("an alternative naming a superseded capture reports its replacement without substituting it", async () => {
  const h = await boot(root());
  try {
    const first = await h.capture(files(1));
    await h.capture(changedBeam());
    const live = await h.ask(sweep);
    const replacement = live.provenance.observationId;
    const point = await h.http("/pe/history", { kind: "captured", document: DOC }, human);
    expect(point.status, point.text).toBe(200);
    const fork = await h.http(
      "/pe/alternatives",
      { document: DOC, point: point.json.id, name: "B" },
      human,
    );
    expect(fork.status, fork.text).toBe(200);
    const alternative = { id: fork.json.alternativeId, revision: 0 };
    for (const selection of [
      { alternative },
      { alternative, observationId: replacement },
      { basis },
    ]) {
      const current = await h.ask(sweep, selection);
      expect(current.status).toBe("answered");
      expect(current.provenance.observationIds).toEqual([replacement]);
    }
    for (const selection of [{ observationId: first }, { observationIds: [first], basis }]) {
      const exact = await h.ask(sweep, selection);
      expect(exact.status).toBe("answered");
      expect(exact.provenance.observationIds).toEqual([first]);
      const atPoint = await h.http(
        "/call",
        { key: "space.query", request: { ...selection, question: sweep } },
        human,
        undefined,
        { "x-pe-history-point": point.json.id },
      );
      expect(atPoint.status, atPoint.text).toBe(200);
      expect(atPoint.json.status).toBe("answered");
      expect(atPoint.json.provenance.observationIds).toEqual([first]);
    }
    const named = await h.ask(sweep, { alternative, observationId: first });
    expect(named.status, JSON.stringify(named.provenance.observationIds)).toBe("gap");
    expect(named.gap).toMatchObject({
      kind: "superseded-observation",
      observationId: first,
      supersededBy: replacement,
    });
    expect(named.gap.reason).toContain(replacement);
    expect(h.requests).toHaveLength(1);
  } finally {
    await h.close();
  }
});

test("one live read repairs two independent digest conflicts without displacing unrelated captures", async () => {
  const h = await boot(root());
  try {
    const post = (minute: number, maxX: number) =>
      files(
        minute,
        encodeSolidBoxChunk({
          docKey: LINK,
          elementId: 777,
          uniqueId: "post",
          category: "Structural Framing",
          box: { ...hostBox, minY: 23, maxY: 43, maxX },
        }),
        777,
      );
    const unrelated = await h.capture(files(0, null));
    const conflicts = [];
    for (const data of [files(1), changedBeam(), post(3, 1), post(4, 1.25)]) {
      conflicts.push(await h.capture(data));
    }
    const dated = await h.ask(sweep, { basis });
    expect(dated.gap.kind).toBe("invalid-snapshot");
    expect(dated.gap.conflictingObservationIds.toSorted()).toEqual(conflicts.toSorted());
    expect(
      dated.gap.conflictingChunkKeys.map((key: { uniqueId: string }) => key.uniqueId).sort(),
    ).toEqual([subjectUniqueId, "post"]);
    const live = await h.ask(sweep);
    expect(h.requests).toHaveLength(1);
    expect(live.status, JSON.stringify(live.gap)).toBe("answered");
    expect(live.answer.verdict).toBe("full-blocked");
    expect(live.provenance.observationIds).toHaveLength(2);
    expect(live.provenance.observationIds).toContain(unrelated);
    expect((await h.ask(sweep)).provenance).toEqual(live.provenance);
    expect(h.requests).toHaveLength(1);
  } finally {
    await h.close();
  }
});
