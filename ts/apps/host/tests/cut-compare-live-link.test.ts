/**
 * Cutover Track 1 · Decision Compare's sides, through the real desktop host doors: a loopback host
 * over its own on-disk pe.db and CAS, the real built Release `Pe.Space.Runner`, and a scripted
 * Revit wire whose roster names the open document's revision (`bootSpaceHost`'s `roster`).
 *
 * 1. `own-cut-fable-compare-live-stale` / `own-cut-astra-compare-opening`: the Live side is the
 *    model the roster has open, resolved as the live Space door and History resolve it. No capture
 *    of that state is a gap (never an older revision's or an earlier opening's answer); with the
 *    model closed the side is labelled by the capture it shows, never `Live`.
 * 2. `own-cut-fable-compare-pin-stale`: a pin measured at another model state is shown with when it
 *    was measured, never as the side's own measurement.
 * 3. `own-cut-astra-compare-gap`: an alternative whose proposals cannot be read answers its
 *    question with a typed gap beside everything else both sides hold, never a 409 for both.
 */
import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { createCasStore } from "@pe/host-internal/cas";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { BEFORE, CROSSING, FENCE, PIPE, capture, ductPicture, sweep } from "./j10-world.ts";
import { boot, call, human, ok, type Host } from "./j10-door.ts";
import { RUNNER_BINARY } from "./space-fixtures.ts";
import type { RosterState } from "./space-host.ts";
import { sha } from "./space-snapshot-fixtures.ts";
import { basis, duct, local1, local2, wall } from "./sync-spool-fixtures.ts";

const DOC = local2;
const LIVE = { kind: "live", document: DOC };

/** One host over `root` whose roster reports `state` (mutable: `rosterChanged()` re-reads it). */
async function world(root: string, state: { revision: number }, sessions = true, fence = FENCE) {
  let pending: unknown = null;
  const roster = (): RosterState => ({ revision: state.revision, links: [] });
  const host = await boot(root, DOC, sessions, () => pending, roster, fence);
  const stateDir = join(root, "state");
  return {
    host,
    stateDir,
    /** A capture of `DOC` at `revision` (its opening is `FENCE`), through the native door. */
    capture: async (revision: number, rows = BEFORE, picture?: Uint8Array) => {
      pending = capture(stateDir, DOC, revision, rows, picture);
      const res = await host.http(
        "/call",
        { key: "revit.detail.space-scene", request: { elementIds: [duct.elementId] } },
        human,
        { document: DOC },
      );
      pending = null;
      expect(res.status, res.text).toBe(200);
      return res.json.evidence.observationId as string;
    },
    point: () => ok(host, "/pe/history", { kind: "captured", document: DOC }),
    compare: (left: unknown, right: unknown, question?: unknown, status = 200) =>
      call(
        host,
        "decision.compare",
        { document: DOC, left, right, ...(question ? { question } : {}) },
        status,
      ),
  };
}

const withRoot = async (run: (root: string) => Promise<void>) => {
  expect(existsSync(RUNNER_BINARY), `Build Pe.Space.Runner first: ${RUNNER_BINARY}`).toBe(true);
  const root = mkdtempSync(join(tmpdir(), "pe-cut-compare-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};
const spatialOf = (view: any) => [
  view.spatialAnswer?.status,
  view.spatialAnswer?.answer?.verdict ?? view.spatialAnswer?.gap?.kind ?? null,
  view.spatialAnswer?.provenance?.observationIds ?? null,
];

test("own-cut-fable-compare-live-stale: the roster is at revision 9 and only revision 8 was captured", async () => {
  await withRoot(async (root) => {
    const w = await world(root, { revision: 9 });
    try {
      // The duct blocks the crossing at revision 8; Revit has moved on to 9 with no capture yet.
      const obs8 = await w.capture(8);
      const point = await w.point();
      expect(point.basisId ?? null, "History attests no state it holds no capture of").toBeNull();
      const before = w.host.wire.count();
      const cmp = await w.compare({ kind: "point", pointId: point.id }, LIVE, sweep(CROSSING));
      expect(w.host.wire.count(), "Compare never acquires").toBe(before);
      // Live is the open model at revision 9: no capture of it, so a gap, never revision 8's answer.
      expect(cmp.right.side.label).toBe("Live");
      expect(cmp.right.side.basisId).toBeNull();
      expect(spatialOf(cmp.right)).toEqual(["gap", "missing-observation", null]);
      expect(cmp.right.side.gaps).toEqual([
        {
          subject: "Space evidence",
          reason: expect.stringMatching(
            /no capture of the open model at revision 9.*last capture is revision 8 of opening open-1/i,
          ),
        },
      ]);
      expect(JSON.stringify(cmp.right)).not.toContain(obs8);
      // The live Space door agrees: it does not accept the revision-8 capture either.
      const door = await call(w.host, "space.query", {
        documentKey: DOC,
        question: sweep(CROSSING),
      });
      expect([door.status, door.gap?.kind]).toEqual(["gap", "missing-observation"]);
    } finally {
      await w.host.close();
    }
  });
}, 120_000);

test("own-cut-fable-compare-live-stale: with captures of 9 then 10 while the roster says 9, Live is 9", async () => {
  await withRoot(async (root) => {
    const w = await world(root, { revision: 9 });
    try {
      const obs9 = await w.capture(9);
      const obs10 = await w.capture(10, [wall(0)]);
      const point = await w.point();
      const cmp = await w.compare({ kind: "point", pointId: point.id }, LIVE, sweep(CROSSING));
      // The point and Live agree on the model the roster has open: revision 9, the duct blocking.
      expect(cmp.right.side.basisId).toBe(cmp.left.side.basisId);
      expect(spatialOf(cmp.right)).toEqual(["answered", "full-blocked", [obs9]]);
      expect(JSON.stringify(cmp.right.spatialAnswer)).not.toContain(obs10);
    } finally {
      await w.host.close();
    }
  });
}, 120_000);

test("own-cut-astra-compare-opening: a reopened model never borrows the previous opening's capture", async () => {
  await withRoot(async (root) => {
    const first = await world(root, { revision: 9 });
    const old = await first.capture(9);
    await first.host.close();
    // The same document reopened: a new opening (open-2), the roster again at revision 9.
    const reopened = { ...FENCE, openId: "open-2" };
    const w = await world(root, { revision: 9 }, true, reopened);
    try {
      const point = await w.point();
      expect(point.basisId ?? null).toBeNull();
      const cmp = await w.compare({ kind: "point", pointId: point.id }, LIVE, sweep(CROSSING));
      expect(cmp.right.side.label).toBe("Live");
      expect(cmp.right.side.basisId).toBeNull();
      expect(spatialOf(cmp.right)).toEqual(["gap", "missing-observation", null]);
      expect(cmp.right.side.gaps[0]?.reason).toMatch(
        /no capture of the open model at revision 9 \(opening open-2\).*revision 9 of opening open-1/i,
      );
      expect(JSON.stringify(cmp.right)).not.toContain(old);
    } finally {
      await w.host.close();
    }
  });
}, 120_000);

test("own-cut-astra-compare-opening: with the model closed the side is labelled by its capture, never Live", async () => {
  await withRoot(async (root) => {
    const first = await world(root, { revision: 9 });
    const obs9 = await first.capture(9);
    await first.host.close();
    const w = await world(root, { revision: 9 }, false);
    try {
      const point = await w.point();
      const cmp = await w.compare({ kind: "point", pointId: point.id }, LIVE, sweep(CROSSING));
      expect(cmp.right.side.label).toBe("Last captured 2026-12-17T10:09:00.000Z, opening open-1");
      expect(cmp.right.side.label).not.toMatch(/live|today/i);
      expect(spatialOf(cmp.right)).toEqual(["answered", "full-blocked", [obs9]]);
      expect(w.host.wire.count()).toBe(0);
    } finally {
      await w.host.close();
    }
  });
}, 120_000);

test("own-cut-fable-compare-pin-stale: a pin measured at revision 9 is not Live's measurement at 10", async () => {
  await withRoot(async (root) => {
    const roster = { revision: 9 };
    const w = await world(root, roster);
    try {
      const picture = ductPicture(DOC, 9);
      const obs9 = await w.capture(9, BEFORE, picture);
      const pin = await ok(w.host, "/pe/space/pins", {
        selection: { basis: basis(9, DOC), observationIds: [obs9] },
        scene: sha(picture),
        subject: `UniqueId:${duct.uniqueId}`,
        path: CROSSING,
        stationFt: 2.5,
        section: { kind: "plane", axis: "x", offset: 10, keep: "below" },
        camera: { kind: "orbit", pivot: [10, 5.5, 8.5], yaw: 1, elev: 0.6, zoom: 1 },
        measurement: {
          derive: "clearance",
          clearance: { widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 },
        },
        omissions: [],
      });
      expect(pin.measurement.verdict).toBe("full-blocked");
      const point = await w.point();
      // Revit moves to revision 10: the duct is gone and the same crossing clears.
      roster.revision = 10;
      await w.host.rosterChanged();
      const obs10 = await w.capture(10, [wall(0)]);
      const cmp = await w.compare({ kind: "point", pointId: point.id }, LIVE, sweep(CROSSING));
      expect(spatialOf(cmp.right)).toEqual(["answered", "full-clear", [obs10]]);
      // The point measured it at its own state: no gap, its own measurement.
      expect(cmp.left.pins.map((p: any) => [p.pin.id, p.gaps])).toEqual([[pin.id, []]]);
      // Live shows the pin with when it was measured, and never as its own measurement.
      expect(cmp.right.pins.map((p: any) => [p.pin.id, p.gaps])).toEqual([
        [
          pin.id,
          [
            {
              role: "model-state",
              basisId: cmp.left.side.basisId,
              observedAt: "2026-12-17T10:09:00.000Z",
              reason: expect.stringMatching(/pinned at another model state.*revision 9/i),
            },
          ],
        ],
      ]);
      const pinChange = cmp.diff.measurementChanges.find((m: any) => m.kind === "pin");
      expect([pinChange.left?.verdict, pinChange.right]).toEqual(["full-blocked", null]);
    } finally {
      await w.host.close();
    }
  });
}, 120_000);

test("own-cut-astra-compare-gap: a lost proposal blob gaps that side's question, never both sides", async () => {
  await withRoot(async (root) => {
    let w = await world(root, { revision: 9 });
    let alternativeId = "";
    let proposalsSha = "";
    try {
      await w.capture(9);
      const point = await w.point();
      const a = await ok(w.host, "/pe/alternatives", {
        document: DOC,
        point: point.id,
        name: "A",
        pins: [],
      });
      alternativeId = a.alternativeId;
      await ok(w.host, `/pe/alternatives/${alternativeId}/work`, {
        expectedRevision: 0,
        work: [{ key: bindWork(SPACE_PROPOSALS_ROUTE, DOC), doc: { edits: [PIPE] } }],
      });
      const whole = await w.compare(
        { kind: "alternative", alternativeId },
        { kind: "point", pointId: point.id },
      );
      proposalsSha = whole.left.work.find((x: any) => x.key.route === SPACE_PROPOSALS_ROUTE).sha256;
      await w.host.close();
      // Only the proposals' bytes are lost; everything else of both sides stays readable.
      rmSync(createCasStore(join(w.stateDir, "blobs")).pathOf(proposalsSha), { force: true });
      w = await world(root, { revision: 9 }, false);
      const pipe = sweep([PIPE.shape.run.start, PIPE.shape.run.end]);
      const cmp = await w.compare(
        { kind: "alternative", alternativeId },
        { kind: "point", pointId: point.id },
        pipe,
      );
      expect(cmp.left.side.gaps).toEqual(
        expect.arrayContaining([
          { subject: `${SPACE_PROPOSALS_ROUTE}/document:${DOC}`, reason: "missing" },
        ]),
      );
      expect([cmp.left.spatialAnswer.status, cmp.left.spatialAnswer.gap.kind]).toEqual([
        "gap",
        "proposals-unreadable",
      ]);
      expect(cmp.left.spatialAnswer.answer).toBeNull();
      // The other side and every other input still answer.
      expect(spatialOf(cmp.right)).toEqual(["answered", "full-clear", expect.any(Array)]);
      expect(cmp.right.work.length).toBeGreaterThan(0);
      // Foreign documents and revisions that do not exist are still refused.
      const foreign = await call(
        w.host,
        "decision.compare",
        { document: local1, left: { kind: "alternative", alternativeId }, right: LIVE },
        409,
      );
      expect(foreign.error.code).toBe("selection.document-mismatch");
      const unknown = await w.compare(
        { kind: "alternative", alternativeId, revision: 7 },
        { kind: "point", pointId: point.id },
        pipe,
        409,
      );
      expect(unknown.error.code).toBe("alternative.unknown");
    } finally {
      await w.host.close();
    }
  });
}, 120_000);
