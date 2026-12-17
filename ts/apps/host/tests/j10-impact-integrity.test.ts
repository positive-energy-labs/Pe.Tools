/**
 * J10 · Sync impact and Timeline integrity (review F3, F4, F9, F11, F12, F13) through the real
 * desktop host doors: its own pe.db, CAS and spool, the real Release `Pe.Space.Runner`, and a
 * scripted Revit wire that only answers captures. Local 2 captures revision 9, pins the duct
 * crossing and forks A (a pipe), D (a box and a rectangular run) and E (a pin its caller measured);
 * then syncs bring the beam (revision 10) and the same content again (revision 11).
 *
 * - F3: a named capture of another revision is a gap, never `full-clear`; another local without a
 *   sync of this central, or a starting sync of another model (Source), refuses.
 * - F8: live against live on a route differs only in elapsed time: no change.
 * - F16: a caller who may not keep local History gets none of it, on `/call` or the Timeline.
 * - F4: A's proposal bytes lost from the CAS make A unknown, never unaffected.
 * - F11/F12: a box, a rectangular run and a caller-measured pin are unknowns, never unaffected.
 * - F13: a retained digest lost from the CAS is a gap on the Timeline, as in Compare, and is no
 *   baseline for the next sync's content.
 * - F9: an alternative forked with Revit closed moves the document's feed dep at once.
 */
import { bindWork, documentKeySchema, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { createCasStore } from "@pe/host-internal/cas";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { mintContext, retireContext } from "../src/page-identity.ts";
import {
  at,
  boot,
  call,
  human,
  imported,
  ok,
  spoolOf,
  syncRows,
  timeline,
  type Host,
} from "./j10-door.ts";
import { AFTER, BEFORE, CROSSING, PIPE, beam, capture, ductPicture } from "./j10-world.ts";
import { RUNNER_BINARY } from "./space-fixtures.ts";
import { ROUTE, sha } from "./space-snapshot-fixtures.ts";
import { basis, digestOf, duct, local1, local2, spool } from "./sync-spool-fixtures.ts";

const DOC = local2;
/** Another model: its own Source, the same element IDs as revision 10. */
const UNRELATED = documentKeySchema.parse("doc:unrelated");
const proposals = bindWork(SPACE_PROPOSALS_ROUTE, DOC);
const BOX = {
  id: "box-d",
  kind: "add",
  shape: {
    category: "Generic Models",
    box: {
      center: [14.5, 10, 4],
      axisX: [1, 0, 0],
      axisY: [0, 1, 0],
      axisZ: [0, 0, 1],
      halfSize: [0.5, 0.5, 0.5],
    },
  },
};
const RECT = {
  id: "rect-d",
  kind: "add",
  shape: {
    category: "Ducts",
    run: {
      start: [12, 12, 4],
      end: [18, 12, 4],
      profile: { kind: "rect", widthFt: 1, heightFt: 0.5, up: [0, 0, 1] },
    },
  },
};
/** Revit captures the scene around one element (the scripted wire answers with `pending`). */
const capturedBy = async (host: Host, elementId: number) => {
  const res = await host.http(
    "/call",
    { key: "revit.detail.space-scene", request: { elementIds: [elementId] } },
    human,
    { document: DOC },
  );
  expect(res.status, res.text).toBe(200);
  return res;
};
/** `host_fact` rows after `seq` that move `dep`, read straight from pe.db. */
const factsMoving = (dbPath: string, after: number, dep: string) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT seq, payload_json AS payload FROM host_fact WHERE seq > ?")
      .all(after)
      .filter((row) => JSON.parse(String(row.payload)).dep === dep);
  } finally {
    db.close();
  }
};
const lastFact = (dbPath: string) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(db.prepare("SELECT max(seq) AS seq FROM host_fact").get()?.seq ?? 0);
  } finally {
    db.close();
  }
};

/** One world for every finding below, built once; each test fails on its own finding alone. */
interface World {
  readonly root: string;
  readonly state: string;
  host: Host;
  readonly s1: string;
  readonly s2: string;
  readonly s3: string;
  readonly sUnrelated: string;
  readonly sSibling: string;
  readonly obs9: string;
  readonly obs10: string;
  readonly sampledPin: string;
  readonly aProposals: string;
  readonly fork: (name: string) => Promise<unknown>;
}
let world: World;

beforeAll(async () => {
  expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
  const root = mkdtempSync(join(tmpdir(), "pe-j10-impact-"));
  const state = join(root, "state");
  const s1 = spool(spoolOf(state), {
    at: at(1),
    after: basis(9, DOC),
    digest: digestOf(BEFORE, 9, DOC),
  });
  let pending: unknown = null;
  let host = await boot(root, DOC, true, () => pending);
  await imported(state);
  const picture = ductPicture(DOC, 9);
  pending = capture(state, DOC, 9, BEFORE, picture);
  const obs9 = (await capturedBy(host, duct.elementId)).json.evidence.observationId as string;
  pending = null;
  // A crossing its caller measured: the host never derived its verdict.
  const sampled = await ok(host, "/pe/space/pins", {
    selection: { basis: basis(9, DOC), observationIds: [obs9] },
    scene: sha(picture),
    subject: `UniqueId:${duct.uniqueId}`,
    path: CROSSING,
    stationFt: 2.5,
    section: { kind: "plane", axis: "x", offset: 10, keep: "below" },
    camera: { kind: "orbit", pivot: [10, 5.5, 8.5], yaw: 1, elev: 0.6, zoom: 1 },
    measurement: { verdict: "sampled-gap", method: "probe", valueFt: 0.2 },
    omissions: [],
  });
  const point = await ok(host, "/pe/history", { kind: "captured", document: DOC });
  const fork = (name: string, pins: string[] = []) =>
    ok(world?.host ?? host, "/pe/alternatives", { document: DOC, point: point.id, name, pins });
  const propose = (id: string, edits: unknown[]) =>
    ok(host, `/pe/alternatives/${id}/work`, {
      expectedRevision: 0,
      work: [{ key: proposals, doc: { edits } }],
    });
  const a = await fork("A");
  const aRevised = await propose(a.alternativeId, [PIPE]);
  const d = await fork("D");
  await propose(d.alternativeId, [BOX, RECT]);
  await fork("E", [sampled.id]);
  await host.close();

  // Host down: the beam arrives (revision 10), then the same content again (revision 11).
  const s2 = spool(spoolOf(state), {
    at: at(2),
    after: basis(10, DOC),
    digest: digestOf(AFTER, 10, DOC),
  });
  const s3 = spool(spoolOf(state), {
    at: at(3),
    after: basis(11, DOC),
    digest: digestOf(AFTER, 11, DOC),
  });
  // Another model's sync of the same elements, and a local 1 sync of this central (its Source).
  const sUnrelated = spool(spoolOf(state), {
    at: at(2),
    after: basis(9, UNRELATED),
    digest: digestOf(AFTER, 9, UNRELATED),
  });
  const sSibling = spool(spoolOf(state), {
    at: at(2),
    after: { ...basis(9, local1), source: DOC },
    digest: { ...digestOf(BEFORE, 9, local1), source: DOC },
  });
  host = await boot(root, DOC, true, () => pending);
  await imported(state);
  pending = capture(state, DOC, 10, AFTER);
  const obs10 = (await capturedBy(host, beam.elementId)).json.evidence.observationId as string;
  pending = null;
  world = {
    root,
    state,
    host,
    s1,
    s2,
    s3,
    sUnrelated,
    sSibling,
    obs9,
    obs10,
    sampledPin: sampled.id,
    aProposals: aRevised.work.find((w: any) => w.key.route === SPACE_PROPOSALS_ROUTE).sha256,
    fork,
  };
}, 120_000);
afterAll(async () => {
  await world?.host.close().catch(() => undefined);
  if (world) rmSync(world.root, { recursive: true, force: true });
});

const impact = (request: object, status = 200) =>
  call(
    world.host,
    "document.sync.impact",
    { before: world.s1, after: world.s2, document: DOC, ...request },
    status,
  );
const others = (result: any) =>
  Object.fromEntries(result.otherAlternatives.map((o: any) => [o.alternative.name, o]));

test("control: over revision 10 the beam blocks A's pipe, only A", async () => {
  const live = await impact({});
  expect([live.evaluationScope, live.observation.observationIds]).toEqual([
    "observed-post-sync-path",
    [world.obs10],
  ]);
  expect(others(live).A).toBeUndefined();
  expect(
    live.affectedAlternatives.map((x: any) => [x.alternative.name, x.findings[0].effect]),
  ).toEqual([["A", "now-blocks"]]);
});

test("F12: a proposed box and a rectangular run are disclosed unknowns, never unaffected", async () => {
  const d = others(await impact({})).D;
  expect(d.status).toBe("unknown");
  expect(d.unknowns).toEqual([
    expect.stringMatching(/add box-d proposes a box/),
    expect.stringMatching(/add rect-d is a rectangular run/),
  ]);
});

test("F11: a pin its caller measured is an unknown, never unaffected", async () => {
  const e = others(await impact({})).E;
  expect(e.status).toBe("unknown");
  expect(e.unknowns).toEqual([
    expect.stringMatching(new RegExp(`pin ${world.sampledPin} was measured by its caller`)),
  ]);
});

test("F3: revision 9's capture named as the post-sync world is a gap, never full-clear", async () => {
  const stale = await impact({ observationId: world.obs9 });
  expect([stale.observation, stale.observationGap]).toEqual([
    null,
    expect.stringMatching(/^other-basis: .*revision/),
  ]);
  expect(stale.affectedAlternatives).toEqual([]);
  expect(stale.otherAlternatives.map((o: any) => [o.alternative.name, o.status]).sort()).toEqual([
    ["A", "unknown"],
    ["D", "unknown"],
    ["E", "unknown"],
  ]);
});

test("F3: another local with no sync of this central refuses, never compares", async () => {
  // Local 1 holds a sync of this central (`sSibling`); local 3 holds none.
  const foreign = await impact({ document: documentKeySchema.parse("doc:central-local-3") }, 409);
  expect(foreign.error.code).toBe("selection.document-mismatch");
});

test("F3: a starting sync of another model refuses; a local of this central still joins", async () => {
  const foreign = await impact({ before: world.sUnrelated }, 409);
  expect(foreign.error.code).toBe("selection.document-mismatch");
  const sibling = await impact({ before: world.sSibling });
  expect(sibling.arrived.map((e: any) => e.uniqueId)).toEqual([beam.uniqueId]);
  expect(sibling.affectedAlternatives.map((x: any) => x.alternative.name)).toEqual(["A"]);
});

test("F8: live against live on a route differs only in elapsed time: no change", async () => {
  const live = { kind: "live" } as const;
  const same = await call(world.host, "decision.compare", {
    document: DOC,
    left: live,
    right: live,
    question: { kind: "route", route: ROUTE },
  });
  // Both sides are real route answers, each stamped with its own search time.
  for (const side of [same.left, same.right])
    expect([side.spatialAnswer.status, typeof side.spatialAnswer.answer.searchMs]).toEqual([
      "answered",
      "number",
    ]);
  expect(same.diff.measurementChanges.find((m: any) => m.kind === "spatial").changed).toBe(false);
});

test("F16: a caller who may not keep local History gets none of it, on any door", async () => {
  const anonymous = mintContext({ kind: "anonymous" });
  const design = new Set([
    "history-point",
    "alternative-fork",
    "alternative-adopted",
    "crossing-pin",
  ]);
  try {
    for (const [key, request] of [
      ["decision.compare", { document: DOC, left: { kind: "live" }, right: { kind: "live" } }],
      ["document.sync.impact", { document: DOC, before: world.s1, after: world.s2 }],
    ] as const) {
      const res = await world.host.http("/call", { key, request }, anonymous);
      expect([res.status, res.json.error.code], res.text).toEqual([403, "history.local-only"]);
    }
    const read = { read: "shell.timeline", args: { document: DOC } };
    const res = await world.host.http("/pe/reads/value", read, anonymous);
    expect(res.status, res.text).toBe(200);
    const kinds: string[] = res.json.value.events.map((e: any) => e.kind);
    expect(kinds.filter((kind) => design.has(kind))).toEqual([]);
    // The rest of the Timeline stands, and a person here still sees the design history.
    expect(kinds).toContain("document-sync");
    const local = (await timeline(world.host, DOC)).map((e) => e.kind);
    expect([...design].filter((kind) => !local.includes(kind))).toEqual(["alternative-adopted"]);
  } finally {
    retireContext(anonymous);
  }
});

test("F4: A's proposal bytes lost from the CAS make A unknown, never nothing-to-check", async () => {
  rmSync(createCasStore(join(world.state, "blobs")).pathOf(world.aProposals));
  const lost = await impact({});
  expect(others(lost).A).toMatchObject({
    status: "unknown",
    unknowns: expect.arrayContaining([expect.stringMatching(/proposals cannot be read/)]),
  });
  expect(lost.affectedAlternatives).toEqual([]);
});

test("F13: a lost retained digest is a gap on the Timeline as in Compare, and no baseline", async () => {
  const { host, s2, s3 } = world;
  const blob = syncRows(host.dbPath).find((r) => r.id === s2).capture.blob.sha256;
  rmSync(createCasStore(join(world.state, "blobs")).pathOf(blob));
  const missing = "The retained capture bytes are missing.";
  expect(await call(host, "document.sync.compare", { before: s2, after: s3 })).toMatchObject({
    status: "gap",
    gaps: [{ occurrenceId: s2, reason: missing }],
  });
  const rows = Object.fromEntries(
    (await timeline(host, DOC))
      .filter((ev) => ev.kind === "document-sync")
      .map((ev) => [ev.source.id, ev]),
  );
  expect(rows[s2]).toMatchObject({
    label: "Sync succeeded · gap · retained capture missing · by kait",
    detail: missing,
  });
  // s3 holds s2's content, but s2 can no longer be served: s1 is the baseline.
  expect(rows[s3].label).toBe(
    "Sync succeeded · content changed since the previous capture · by kait",
  );
});

test("F9: with Revit closed, a fork moves the document's dep in the feed's own log at once", async () => {
  await world.host.close();
  world.host = await boot(world.root, DOC, false);
  const before = lastFact(world.host.dbPath);
  await world.fork("F");
  expect(factsMoving(world.host.dbPath, before, `document:${DOC}`)).toHaveLength(1);
  expect(world.host.wire.count(), "Revit closed: no exchange").toBe(0);
});
