/**
 * J10 · Sync impact and Timeline integrity (review F3, F4, F9, F11, F12, F13) through the real
 * desktop host doors: its own pe.db, CAS and spool, the real Release `Pe.Space.Runner`, and a
 * scripted Revit wire that only answers captures. Local 2 captures revision 9, pins the duct
 * crossing and forks A (a pipe), D (a box and a rectangular run) and E (a pin its caller measured);
 * then syncs bring the beam (revision 10) and the same content again (revision 11).
 *
 * - F3: a named capture of another revision is a gap, never `full-clear`; another local without a
 *   sync of this central refuses.
 * - F4: A's proposal bytes lost from the CAS make A unknown, never unaffected.
 * - F11/F12: a box, a rectangular run and a caller-measured pin are unknowns, never unaffected.
 * - F13: a retained digest lost from the CAS is a gap on the Timeline, as in Compare, and is no
 *   baseline for the next sync's content.
 * - F9: an alternative forked with Revit closed moves the document's feed dep at once.
 */
import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { createCasStore } from "@pe/host-internal/cas";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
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
import { sha } from "./space-snapshot-fixtures.ts";
import { basis, digestOf, duct, local1, local2, spool } from "./sync-spool-fixtures.ts";

const DOC = local2;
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

test("J10 F3 F4 F9 F11 F12 F13: impact and the Timeline never call a lost or unchecked design clear", async () => {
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
  try {
    await imported(state);
    const picture = ductPicture(DOC, 9);
    pending = capture(state, DOC, 9, BEFORE, picture);
    const scene = (await capturedBy(host, duct.elementId)).json;
    const obs9 = scene.evidence.observationId as string;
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
      ok(host, "/pe/alternatives", { document: DOC, point: point.id, name, pins });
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
    host = await boot(root, DOC, true, () => pending);
    await imported(state);
    pending = capture(state, DOC, 10, AFTER);
    const recaptured = await capturedBy(host, beam.elementId);
    const obs10 = recaptured.json.evidence.observationId as string;
    pending = null;
    const impact = (request: object, status = 200) =>
      call(
        host,
        "document.sync.impact",
        { before: s1, after: s2, document: DOC, ...request },
        status,
      );
    const others = (result: any) =>
      Object.fromEntries(result.otherAlternatives.map((o: any) => [o.alternative.name, o]));

    // The control: over revision 10 the beam blocks A's pipe; D and E stay unknown, by name.
    const live = await impact({});
    expect(live.observation.observationIds).toEqual([obs10]);
    expect(
      live.affectedAlternatives.map((x: any) => [x.alternative.name, x.findings[0].effect]),
    ).toEqual([["A", "now-blocks"]]);
    const unchecked = others(live);
    expect(unchecked.D.status).toBe("unknown");
    expect(unchecked.D.unknowns).toEqual([
      expect.stringMatching(/add box-d proposes a box/),
      expect.stringMatching(/add rect-d is a rectangular run/),
    ]);
    expect(unchecked.E.status).toBe("unknown");
    expect(unchecked.E.unknowns).toEqual([
      expect.stringMatching(new RegExp(`pin ${sampled.id} was measured by its caller`)),
    ]);

    // F3: revision 9's capture is not revision 10's world: a named gap, nothing called clear.
    const stale = await impact({ observationId: obs9 });
    expect([stale.observation, stale.observationGap]).toEqual([
      null,
      expect.stringMatching(/^other-basis: .*revision/),
    ]);
    expect(stale.affectedAlternatives).toEqual([]);
    expect(others(stale).A).toMatchObject({ status: "unknown" });
    expect(stale.otherAlternatives.every((o: any) => o.status === "unknown")).toBe(true);
    // Another local with no sync of this central: refused, never compared against local 2.
    const foreign = await impact({ document: local1 }, 409);
    expect(foreign.error.code).toBe("selection.document-mismatch");

    // F4: A's proposal bytes lost from the CAS: A is unknown, never "nothing to check".
    const cas = createCasStore(join(state, "blobs"));
    const aBytes = aRevised.work.find((w: any) => w.key.route === SPACE_PROPOSALS_ROUTE).sha256;
    rmSync(cas.pathOf(aBytes));
    const lost = await impact({});
    expect(lost.affectedAlternatives).toEqual([]);
    expect(others(lost).A).toMatchObject({
      status: "unknown",
      unknowns: expect.arrayContaining([expect.stringMatching(/proposals cannot be read/)]),
    });

    // F13: s2's retained digest lost: a gap on the Timeline exactly as in Compare, and s3's
    // identical content is measured against s1, the last capture that can still be served.
    const s2Blob = syncRows(host.dbPath).find((r) => r.id === s2).capture.blob.sha256;
    rmSync(cas.pathOf(s2Blob));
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
    expect(rows[s3].label).toBe(
      "Sync succeeded · content changed since the previous capture · by kait",
    );

    // F9: Revit closed; a fork moves the document's dep in the feed's own log, now.
    await host.close();
    host = await boot(root, DOC, false);
    const before = lastFact(host.dbPath);
    await fork("F");
    expect(factsMoving(host.dbPath, before, `document:${DOC}`)).toHaveLength(1);
    expect(host.wire.count(), "Revit closed: no exchange").toBe(0);
  } finally {
    await host.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
