/** A design question through the real HTTP, CLI and MCP doors, over persisted PESG and the Release runner. */
import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { reveal } from "@pe/host-contracts/credential-read";
import { createCasStore } from "@pe/host-internal/cas";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { encodeSolidBoxChunk, IDENTITY, REPO_ROOT } from "./space-fixtures.ts";
import {
  DOC,
  FENCE,
  LINK,
  ROUTE,
  hostSource,
  linkSource,
  sha,
  snapshotOf,
  stage,
} from "./space-snapshot-fixtures.ts";

const basis = { key: DOC, source: DOC, fence: FENCE, revision: 9 };
const shift = (dx: number) => [...IDENTITY.slice(0, 12), dx, 0, 0, 1];
const fan = encodeSolidBoxChunk({
  docKey: LINK,
  elementId: 101,
  uniqueId: "fan",
  category: "Mechanical Equipment",
  box: { minX: 3, minY: 9, minZ: 4, maxX: 5, maxY: 11, maxZ: 6 },
});
const duct = encodeSolidBoxChunk({
  docKey: DOC,
  elementId: 102,
  uniqueId: "duct",
  category: "Ducts",
  box: { minX: 7, minY: 7, minZ: 4, maxX: 9, maxY: 13, maxZ: 6 },
});
const placed = (chunk: typeof fan, elementId: number) => ({
  elementId,
  subjectUniqueId: chunk.ref.key.uniqueId,
  chunkSha256: chunk.ref.sha256,
  outcome: "acquired",
  reason: "none",
});
const snapshot = snapshotOf({
  token: "j8",
  revision: 9,
  observedAt: "2026-12-17T09:00:00Z",
  reach: { minX: -30, minY: -30, minZ: -30, maxX: 70, maxY: 60, maxZ: 40 },
  sources: [hostSource(9), linkSource("east", IDENTITY), linkSource("west", shift(30))],
  placed: [
    { sourceIndex: 0, elements: [placed(duct, 102)] },
    { sourceIndex: 1, elements: [placed(fan, 101)] },
    { sourceIndex: 2, elements: [placed(fan, 101)] },
  ],
  chunks: [fan.ref, duct.ref],
});
const placement = (linkUniqueId: string | null) => ({ hostDocumentKey: DOC, linkUniqueId });
const cross = (x: number) => ({
  kind: "clearance",
  clearance: {
    polyline: [
      [x, 10, 2],
      [x, 10, 8],
    ],
    widthFt: 0.5,
    heightFt: 0.5,
    clearanceFt: 0,
  },
});
const scene = {
  kind: "scene",
  scene: {
    focus: [{ documentKey: LINK, placement: placement("east"), subjectUniqueId: "fan" }],
    contextPaddingFt: 12,
    contextRepresentation: "meshes",
  },
};
type Host = Awaited<ReturnType<typeof bootSpaceHost>>;

/** Use an actual Pea process, with a credential minted by this isolated host. */
async function pea(host: Host, input: unknown) {
  const who = mintContext({ kind: "human", via: "cli" });
  const file = join(host.stateDir, "space-question.json");
  writeFileSync(file, JSON.stringify(input));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "jiti/register",
        "apps/pea/src/main.ts",
        "host",
        "call",
        "--host",
        host.baseUrl,
        "--key",
        "space.query",
        "--request-file",
        file,
        "--json",
      ],
      {
        cwd: join(REPO_ROOT, "ts"),
        env: { ...process.env, [HOST_CONTEXT_VARIABLE]: reveal(who) },
        timeout: 30_000,
      },
    );
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ kind: "executed", result: { kind: "immediate" } });
    return result.result.data;
  } finally {
    retireContext(who);
  }
}

async function start(stateRoot: string, sessions: boolean) {
  const human = mintContext({ kind: "human", via: "local" });
  let pending: unknown = null;
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions,
    reply: (key) => (key === "revit.detail.space-scene" ? pending : null),
  });
  const post = async (path: string, body: unknown, status = 200) => {
    const res = await host.http(path, body, human);
    expect(res.status, res.text).toBe(status);
    return res.json;
  };
  const ask = async (request: unknown, headers: Record<string, string> = {}, status = 200) => {
    const calls = host.wire.count();
    const res = await host.http(
      "/call",
      { key: "space.query", request },
      human,
      undefined,
      headers,
    );
    expect(res.status, res.text).toBe(status);
    expect(host.wire.count()).toBe(calls);
    return res.json;
  };
  return {
    host,
    ask,
    post,
    async capture(sceneBytes?: Uint8Array) {
      const staging = stage(host.stateDir, {
        snapshot,
        chunks: [fan.chunk.bytes, duct.chunk.bytes],
        ...(sceneBytes ? { scene: sceneBytes } : {}),
      });
      pending = { evidence: { documentKey: DOC, staging: staging.receipt } };
      const res = await host.http(
        "/call",
        { key: "revit.detail.space-scene", request: { elementIds: [102] } },
        human,
        { document: DOC },
      );
      expect(res.status, res.text).toBe(200);
      return res.json.evidence.observationId as string;
    },
    point: async () =>
      (await post("/pe/history", { kind: "captured", document: DOC })).id as string,
    fork: async (point: string) =>
      (await post("/pe/alternatives", { document: DOC, point, name: "B" })).alternativeId as string,
    revise: (id: string, expectedRevision: number, edits: unknown[], status = 200) =>
      post(
        `/pe/alternatives/${id}/work`,
        { expectedRevision, work: [{ key: bindWork(SPACE_PROPOSALS_ROUTE, DOC), doc: { edits } }] },
        status,
      ),
    artifact: async (id: string, status = 200) => {
      const result = await host.get(`/pe/space/scenes/${id}/artifact`, human);
      expect(result.status).toBe(status);
      if (status === 200) expect(sha(result.bytes)).toBe(id);
      return result.bytes;
    },
    close: async () => {
      await host.close();
      retireContext(human);
    },
  };
}
const evict = (stateRoot: string, digest: string) => {
  const cache = join(stateRoot, "state", "disposable");
  expect(createCasStore(cache).has(digest)).toBe(true);
  rmSync(cache, { recursive: true });
  for (const name of ["cache.db", "cache.db-wal", "cache.db-shm"])
    rmSync(join(stateRoot, "state", name), { force: true });
};
const pin = (side: string | { id: string; revision: number }, digest: string) => ({
  selection: typeof side === "string" ? { basis, observationId: side } : { alternative: side },
  scene: digest,
  subject: "UniqueId:fan@doc-space-offline/east",
  path: cross(4).clearance.polyline,
  stationFt: 2,
  section: { kind: "plane", axis: "x", offset: 4, keep: "below" },
  camera: { kind: "orbit", pivot: [4, 10, 5], yaw: 1, elev: 0.6, zoom: 1 },
  measurement: { derive: "clearance", clearance: { widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 } },
  omissions: [],
});
const at = (point: string) => ({ "x-pe-history-point": point });
// The runner measures each sweep anew. Its elapsed milliseconds are the only volatile field.
const calculation = (answer: Record<string, unknown>) => {
  const { ms: _, ...rest } = answer;
  return JSON.stringify(rest);
};

test("An empty design stays proposed, rejects competing selectors, and an evicted observed picture can still be pinned", async () => {
  const stateRoot = join(process.env.PE_TEST_HOME_ROOT!, randomUUID());
  let h = await start(stateRoot, true);
  try {
    const observationId = await h.capture();
    const question = cross(4);
    const original = await h.ask({ documentKey: DOC, question });
    expect(original.answer.verdict).toBe("full-blocked");
    const picture = await h.ask({ observationId, question: scene });
    const point = await h.point();
    const id = await h.fork(point);
    const alternative = { id, revision: 0 };
    const request = { alternative, question };
    const empty = await h.ask(request);
    expect(empty.selection).toEqual({
      intent: "analysis",
      point,
      laterEvidence: [],
      origin: "proposed",
      alternative: { ...alternative, proposalsSha256: null },
    });
    expect(calculation(empty.answer)).toBe(calculation(original.answer));
    for (const headers of [at(point), { ...at(point), "x-pe-history-compare": "now" }]) {
      expect((await h.ask(request, headers, 400)).error.code).toBe("read.invalid");
    }
    expect((await h.ask({ ...request, basis }, {}, 400)).error.code).toBe("read.invalid");
    expect((await h.ask({ ...request, documentKey: LINK }, {}, 409)).error.code).toBe(
      "selection.document-mismatch",
    );
    for (const missing of [
      { id: randomUUID(), revision: 0 },
      { id, revision: 1 },
    ])
      expect((await h.ask({ alternative: missing, question }, {}, 409)).error.code).toBe(
        "alternative.unknown",
      );
    const cli = await pea(h.host, request);
    expect(cli.selection).toEqual(empty.selection);
    expect(calculation(cli.answer)).toBe(calculation(empty.answer));
    await h.close();
    evict(stateRoot, picture.answer.artifact.id);
    h = await start(stateRoot, false);
    const saved = await h.post("/pe/space/pins", pin(observationId, picture.answer.artifact.id));
    expect(saved.measurement).toMatchObject({
      verdict: "full-blocked",
      obstructions: [{ handle: { uniqueId: "fan", linkInstanceUniqueId: "east" } }],
    });
    // The same bytes have two distinct receipts. Only the observed pin is admissible.
    const same = await h.ask({ alternative, question: scene });
    expect(JSON.stringify(same.answer)).toBe(JSON.stringify(picture.answer));
    expect(
      (await h.post("/pe/space/pins", pin(alternative, same.answer.artifact.id), 409)).error.details
        .problem,
    ).toBe("space.pin-alternative");
    await h.post("/pe/space/pins", pin(observationId, same.answer.artifact.id));
    expect(h.host.wire.count()).toBe(0);
  } finally {
    await h.close();
  }
}, 60_000);

const move = {
  id: "move-fan",
  kind: "move",
  subject: { placement: placement("east"), uniqueId: "fan" },
  delta: shift(10),
};

test.each(["projection", "retained scene"])(
  "CE-HOST-1: the observed %s stays pinnable after a design draws identical bytes",
  async (source) => {
    const root = join(process.env.PE_TEST_HOME_ROOT!, randomUUID());
    let h = await start(root, true);
    try {
      const observationId = await h.capture();
      const question = { ...scene, scene: { ...scene.scene, contextPaddingFt: 5 } };
      const observedFirst =
        source === "projection" ? await h.ask({ observationId, question }) : null;
      const id = await h.fork(await h.point());
      const alternative = { id, revision: 1 };
      await h.revise(id, 0, [
        {
          ...move,
          subject: { ...move.subject, placement: placement("west") },
          delta: shift(2),
        },
      ]);
      const proposed = await h.ask({ alternative, question });
      const observed = observedFirst ?? (await h.ask({ observationId, question }));
      const digest = observed.answer.artifact.id;
      expect(proposed.answer.artifact.id).toBe(digest);
      const selected =
        source === "retained scene" ? await h.capture(await h.artifact(digest)) : observationId;
      if (source === "retained scene") expect(selected).not.toBe(observationId);
      await h.close();
      evict(root, digest);
      // An identical crop must retain both receipts, in either insertion order.
      const db = new DatabaseSync(h.host.dbPath, { readOnly: true });
      try {
        const receipts = db
          .prepare("SELECT value FROM kv WHERE ns = 'space_picture_recipe' AND key LIKE ?")
          .all(`${digest}|%`);
        expect(receipts.map(({ value }) => JSON.parse(String(value)).alternative)).toEqual(
          expect.arrayContaining([null, proposed.selection.alternative]),
        );
      } finally {
        db.close();
      }
      h = await start(root, false);
      expect(
        (await h.post("/pe/space/pins", pin(alternative, digest), 409)).error.details.problem,
      ).toBe("space.pin-alternative");
      const body = pin(selected, digest);
      await h.post(
        "/pe/space/pins",
        { ...body, selection: { ...body.selection, alternative } },
        400,
      );
      const saved = await h.post("/pe/space/pins", body);
      expect(saved.selection).toEqual(body.selection);
      expect(saved.measurement.verdict).toBe("full-blocked");
      expect(h.host.wire.count()).toBe(0);
    } finally {
      await h.close();
    }
  },
  60_000,
);

test("CE-HOST-2: a move by 2^-24 feet has the same digest in Pe.Space and the host", async () => {
  const h = await start(join(process.env.PE_TEST_HOME_ROOT!, randomUUID()), true);
  try {
    await h.capture();
    const id = await h.fork(await h.point());
    await h.revise(id, 0, [{ ...move, delta: shift(2 ** -24) }]);
    const proposed = await h.ask({ alternative: { id, revision: 1 }, question: cross(4) });
    expect(proposed.status).toBe("answered");
    expect(proposed.answer.obstructions).toMatchObject([{ handle: { proposal: move.id } }]);
  } finally {
    await h.close();
  }
}, 60_000);

const replace = {
  id: "reroute-duct",
  kind: "replace",
  subject: { placement: placement(null), uniqueId: "duct" },
  shape: {
    category: "Ducts",
    run: {
      start: [24, 7, 5],
      end: [24, 13, 5],
      profile: { kind: "rect", widthFt: 1.5, heightFt: 1, up: [0, 0, 1] },
    },
  },
};
const pipe = {
  id: "new-pipe",
  kind: "add",
  shape: {
    category: "Pipes",
    run: { start: [20, 10, 5], end: [28, 10, 5], profile: { kind: "round", diameterFt: 0.5 } },
  },
};
const edits = [move, replace, pipe];

test("A diagonal proposed pipe clears a nearby aisle and blocks it when moved across", async () => {
  const h = await start(join(process.env.PE_TEST_HOME_ROOT!, randomUUID()), true);
  try {
    await h.capture();
    const id = await h.fork(await h.point());
    const from = [2, 5, 5];
    const to = [28, 5, 5];
    const question = {
      kind: "route",
      route: {
        ...ROUTE,
        corridor: [0, 0, 0, 40, 30, 12],
        from: { ...ROUTE.from, point: from },
        to: { ...ROUTE.to, point: to },
        checkPolyline: [from, to],
      },
    };
    const stagePipe = (revision: number, start: number[], end: number[]) =>
      h.revise(id, revision, [
        {
          ...pipe,
          shape: { ...pipe.shape, run: { ...pipe.shape.run, start, end } },
        },
      ]);
    await stagePipe(0, [10, 20, 5], [15, 25, 5]);
    const alternative = { id, revision: 1 };
    const clear = await h.ask({ alternative, question });
    expect(clear.answer.certified).toMatchObject([{ verdict: "CLEAR" }]);
    for (const whole of [question, scene]) {
      const invalid = await h.ask({
        alternative,
        question: { ...whole, proposalExclusions: [pipe.id] },
      });
      expect(invalid.gap.kind).toBe("unsupported-question");
    }
    await stagePipe(1, [10, 2, 3], [15, 8, 7]);
    const crossing = await h.ask({ alternative: { id, revision: 2 }, question });
    expect(crossing.answer.advisory).toMatchObject([
      { verdict: "BLOCKED", obstacleProposal: pipe.id },
    ]);
  } finally {
    await h.close();
  }
}, 60_000);

test("All other Space questions see the same removed duct and proposed box", async () => {
  const h = await start(join(process.env.PE_TEST_HOME_ROOT!, randomUUID()), true);
  try {
    await h.capture();
    const id = await h.fork(await h.point());
    const box = {
      center: [14, 10, 5],
      axisX: [1, 0, 0],
      axisY: [0, 1, 0],
      axisZ: [0, 0, 1],
      halfSize: [1, 1, 1],
    };
    const proposal = "unit-B";
    await h.revise(id, 0, [
      {
        kind: "remove",
        id: "remove-duct",
        subject: { placement: { hostDocumentKey: DOC }, uniqueId: "duct" },
      },
      { kind: "add", id: proposal, shape: { category: "Mechanical Equipment", box } },
    ]);
    const alternative = { id, revision: 1 };
    const region = { kind: "box", box: ROUTE.corridor };
    const questions = [
      { kind: "containment", containment: { point: box.center } },
      { kind: "corridor", corridor: { box: region.box } },
      { kind: "census", census: { box: region.box } },
      { kind: "slice", slice: { region, z0: 4.5, z1: 5.5, maxPieces: 50 } },
      {
        kind: "probe",
        probe: { region, at: [12, 10, 5], maxDistanceFt: 3.5, purpose: "Obstructions" },
      },
      { kind: "sweep", sweep: { region, ...cross(14).clearance } },
      { kind: "route", route: ROUTE },
    ];
    const removed = await h.ask({ alternative, question: cross(8) });
    expect(removed.answer.verdict).toBe("full-clear");
    const ductFocus = {
      kind: "scene",
      scene: {
        ...scene.scene,
        focus: [{ documentKey: DOC, placement: placement(null), subjectUniqueId: "duct" }],
      },
    };
    expect(await h.ask({ alternative, question: ductFocus })).toMatchObject({
      status: "gap",
      gap: { kind: "omitted", proposal: "remove-duct" },
    });
    const bounded = await h.ask({
      alternative,
      question: {
        ...ductFocus,
        scene: {
          ...ductFocus.scene,
          bounds: { minX: 0, minY: 0, minZ: 0, maxX: 20, maxY: 20, maxZ: 10 },
        },
      },
    });
    expect(bounded.answer.artifact.scene.completeness.limitReason).toBe(
      "focus-removed-by-proposal",
    );
    // The focus fan consumes all twelve triangles. The proposed box cannot quietly disappear.
    const limited = await h.ask({
      alternative,
      question: { ...scene, scene: { ...scene.scene, maxTriangles: 12 } },
    });
    expect(limited).toMatchObject({
      status: "gap",
      gap: { kind: "omitted", proposal },
      answer: null,
    });
    expect(removed.selection).toMatchObject({
      origin: "proposed",
      alternative: { ...alternative, proposalsSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    for (const question of questions) {
      const { selection, status, answer, gap } = await h.ask({ alternative, question });
      expect(status, JSON.stringify({ question, gap })).toBe("answered");
      expect(selection).toEqual(removed.selection);
      if (question.kind === "corridor") {
        expect(answer.obstacles).toHaveLength(2);
        expect(answer.obstacles).toContainEqual(
          expect.objectContaining({ handle: expect.objectContaining({ proposal }) }),
        );
      }
      if (question.kind === "containment") expect(answer.containingHandle.proposal).toBe(proposal);
    }
    expect((await h.ask({ documentKey: DOC, question: cross(8) })).answer.verdict).toBe(
      "full-blocked",
    );
  } finally {
    await h.close();
  }
}, 60_000);

test("The aisle, both placements and the pipe crossing stay isolated across seal, eviction and restart", async () => {
  const stateRoot = join(process.env.PE_TEST_HOME_ROOT!, randomUUID());
  let h = await start(stateRoot, true);
  try {
    const observationId = await h.capture();
    const question = cross(14);
    const live = { documentKey: DOC, question };
    const observed = await h.ask(live);
    expect(observed).toMatchObject({
      answer: { verdict: "full-clear", obstructions: [] },
      selection: { origin: "observed", alternative: null },
    });
    expect(
      (await h.ask({ documentKey: DOC, question: cross(8) })).answer.obstructions,
    ).toMatchObject([{ handle: { uniqueId: "duct" } }]);
    const originalScene = await h.ask({ observationId, question: scene });
    const base = await h.point();
    const id = await h.fork(base);
    expect((await h.revise(id, 0, [{ ...move, extra: true }], 422)).error.details.problem).toBe(
      "work.invalid",
    );
    const revision = await h.revise(id, 0, edits);
    expect(revision.docs).toContainEqual({
      key: bindWork(SPACE_PROPOSALS_ROUTE, DOC),
      doc: { edits },
    });
    expect((await h.revise(id, 0, [], 409)).error.details.problem).toBe("alternative.stale");
    const alternative = { id, revision: 1 };
    const request = { ...live, alternative };
    const proposed = await h.ask(request);
    expect(proposed).toMatchObject({
      status: "answered",
      liveSession: null,
      provenance: { observationIds: [observationId] },
      selection: {
        point: base,
        origin: "proposed",
        alternative: { ...alternative, proposalsSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      },
      answer: {
        verdict: "full-blocked",
        obstructions: [
          { handle: { uniqueId: "fan", linkInstanceUniqueId: "east", proposal: move.id } },
        ],
      },
    });
    const check = async (x: number) => (await h.ask({ alternative, question: cross(x) })).answer;
    for (const x of [4, 8]) expect((await check(x)).verdict).toBe("full-clear");
    const west = await check(34);
    expect(west.obstructions).toMatchObject([
      { handle: { uniqueId: "fan", linkInstanceUniqueId: "west" } },
    ]);
    expect(west.obstructions[0].handle.proposal).toBeUndefined();
    expect((await check(22)).obstructions).toMatchObject([{ handle: { proposal: pipe.id } }]);
    // Sweep the proposed pipe's own profile along its centreline, excluding only that pipe.
    const run = pipe.shape.run;
    const crossing = await h.ask({
      alternative,
      question: {
        kind: "clearance",
        proposalExclusions: [pipe.id],
        clearance: {
          polyline: [run.start, run.end],
          widthFt: run.profile.diameterFt,
          heightFt: run.profile.diameterFt,
          clearanceFt: 0,
        },
      },
    });
    expect(crossing.provenance.proposalExclusions).toEqual([pipe.id]);
    expect(crossing.answer).toMatchObject({
      verdict: "full-blocked",
      obstructions: [{ handle: { uniqueId: "duct", proposal: replace.id } }],
    });
    const invalid = await h.ask({
      alternative,
      question: { ...question, proposalExclusions: ["unknown"] },
    });
    expect(invalid.gap).toMatchObject({ kind: "unsupported-question", proposal: "unknown" });
    const outside = await h.ask({ alternative, question: cross(200) });
    expect(outside).toMatchObject({
      status: "gap",
      gap: { kind: "outside-reach" },
      selection: { origin: "proposed" },
    });
    const picture = await h.ask({ alternative, question: scene });
    expect(picture.selection).toEqual(proposed.selection);
    const digest = picture.answer.artifact.id;
    expect(digest).not.toBe(originalScene.answer.artifact.id);
    const bytes = await h.artifact(digest);
    const header = JSON.parse(
      Buffer.from(bytes)
        .subarray(8, 8 + Buffer.from(bytes).readUInt32LE(4))
        .toString(),
    );
    expect(header.elements).toContainEqual(
      expect.objectContaining({
        focus: true,
        handle: expect.objectContaining({ proposal: move.id, uniqueId: "fan" }),
      }),
    );
    expect(
      (await h.post("/pe/space/pins", pin(alternative, digest), 409)).error.details.problem,
    ).toBe("space.pin-alternative");
    // Claiming observed reality cannot turn a proposed-only recipe into observed evidence.
    expect(
      (await h.post("/pe/space/pins", pin(observationId, digest), 409)).error.details.problem,
    ).toBe("space.pin");

    // Seal immediately after proposed reads: no intervening live lookup can repair a leak.
    const sealed = await h.point();
    for (const point of [base, sealed]) {
      const saved = await h.ask({ question, intent: "saved" }, at(point));
      expect(saved.selection).toMatchObject({
        origin: "observed",
        alternative: null,
        intent: "saved",
      });
      expect(JSON.stringify(saved.answer)).toBe(JSON.stringify(observed.answer));
      expect((await h.ask({ question: scene, intent: "saved" }, at(point), 409)).error.code).toBe(
        "history.unavailable",
      );
      expect((await h.ask({ question: scene }, at(point))).answer.artifact.id).toBe(
        originalScene.answer.artifact.id,
      );
    }
    const back = await h.ask(live);
    expect(back.selection).toEqual(observed.selection);
    expect(calculation(back.answer)).toBe(calculation(observed.answer));
    const restored = await h.ask({ observationId, question: scene });
    expect(JSON.stringify(restored.answer)).toBe(JSON.stringify(originalScene.answer));
    // Advance the same fork. Both redraw and explicit queries must use revision 1.
    await h.revise(id, 1, [
      {
        id: "missing",
        kind: "remove",
        subject: { placement: placement(null), uniqueId: "absent" },
      },
    ]);
    const missing = await h.ask({ ...live, alternative: { id, revision: 2 } });
    expect(missing).toMatchObject({
      status: "gap",
      gap: { kind: "proposal-unresolved", proposal: "missing" },
    });
    await h.close();
    evict(stateRoot, digest);
    h = await start(stateRoot, false);
    expect(Buffer.from(await h.artifact(digest)).equals(Buffer.from(bytes))).toBe(true);
    const restartedPicture = await h.ask({ alternative, question: scene });
    expect(JSON.stringify(restartedPicture.answer)).toBe(JSON.stringify(picture.answer));
    expect(
      (await h.post("/pe/space/pins", pin(alternative, digest), 409)).error.details.problem,
    ).toBe("space.pin-alternative");
    const again = await h.ask(request);
    expect(again.selection).toEqual(proposed.selection);
    expect(calculation(again.answer)).toBe(calculation(proposed.answer));
    const dated = await h.ask({ observationId, question });
    expect(dated.selection).toEqual(observed.selection);
    expect(calculation(dated.answer)).toBe(calculation(observed.answer));
    const kept = await h.ask({ question, intent: "saved" }, at(sealed));
    expect(JSON.stringify(kept.answer)).toBe(JSON.stringify(observed.answer));
    const cli = await pea(h.host, request);
    const mcp = await (
      await h.host.mcp()
    ).callTool("pe_read", { key: "op:space.query", input: request });
    expect(mcp.isError, mcp.text).toBe(false);
    for (const side of [cli, mcp.parsed.value ?? mcp.parsed.result ?? mcp.parsed]) {
      expect(side.selection).toEqual(proposed.selection);
      expect(side.answer.verdict).toBe(proposed.answer.verdict);
      expect(side.answer.obstructions).toEqual(proposed.answer.obstructions);
    }
    expect(h.host.wire.count()).toBe(0);

    // Lose the *old* edit body as well as both caches. The digest cannot silently redraw
    // as observed or at the new head. The observed picture still has its own recipe.
    await h.close();
    evict(stateRoot, digest);
    const store = createCasStore(join(stateRoot, "state", "blobs"));
    rmSync(store.pathOf(revision.work[0].sha256));
    h = await start(stateRoot, false);
    await h.artifact(digest, 404);
    expect((await h.ask(request, {}, 409)).error.code).toBe("alternative.gap");
    await h.artifact(originalScene.answer.artifact.id);
    expect(h.host.wire.count()).toBe(0);
  } finally {
    await h.close();
  }
}, 60_000);
