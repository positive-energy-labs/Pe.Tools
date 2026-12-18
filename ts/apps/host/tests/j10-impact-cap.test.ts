/**
 * J10 F11 · a pin's own witness cap through the real desktop host doors and the real Release
 * `Pe.Space.Runner`. Local 2 pins a vertical path through 66 stacked boxes at revision 9: Pe.Space
 * names only the nearest 64. Two later syncs keep then drop exactly the boxes it did not name, so a
 * clear path today cannot show they never obstructed the pin: the alternative is unknown, never
 * unaffected, and the cap stays disclosed beside findings about the boxes it did name.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { at, boot, call, human, imported, ok, spoolOf } from "./j10-door.ts";
import { BEFORE, capture, ductPicture } from "./j10-world.ts";
import { sha } from "./space-snapshot-fixtures.ts";
import { basis, digestOf, duct, local2, spool } from "./sync-spool-fixtures.ts";

const DOC = local2;
/** 66 thin boxes stacked on the vertical path at x 25, y 5.5 (clear of the wall and the duct). */
const STACK = Array.from({ length: 66 }, (_, i) => ({
  ...duct,
  uniqueId: `stack-uid-${i}`,
  elementId: 25_000 + i,
  box: { minX: 24, maxX: 26, minY: 5, maxY: 6, minZ: 6.1 + i * 0.06, maxZ: 6.13 + i * 0.06 },
}));
const CAP = /Pe\.Space named only its nearest 64 obstructions when it was pinned/;

test("F11: a pin whose own witness list was capped is unknown when an unnamed box departs", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-j10-cap-"));
  const state = join(root, "state");
  const sync = (revision: number, rows: typeof BEFORE) =>
    spool(spoolOf(state), {
      at: at(revision),
      after: basis(revision, DOC),
      digest: digestOf(rows, revision, DOC),
    });
  let pending: unknown = null;
  const capturedBy = (host: Awaited<ReturnType<typeof boot>>) =>
    host
      .http(
        "/call",
        { key: "revit.detail.space-scene", request: { elementIds: [duct.elementId] } },
        human,
        { document: DOC },
      )
      .then((res) => (expect(res.status, res.text).toBe(200), res.json));
  const s9 = sync(9, [...BEFORE, ...STACK]);
  let host = await boot(root, DOC, true, () => pending);
  try {
    await imported(state);
    const picture = ductPicture(DOC, 9);
    pending = capture(state, DOC, 9, [...BEFORE, ...STACK], picture);
    const obs9 = (await capturedBy(host)).evidence.observationId;
    const pin = await ok(host, "/pe/space/pins", {
      selection: { basis: basis(9, DOC), observationIds: [obs9] },
      scene: sha(picture),
      subject: `UniqueId:${duct.uniqueId}`,
      path: [
        [25, 5.5, 6],
        [25, 5.5, 11],
      ],
      stationFt: 2.5,
      section: { kind: "plane", axis: "x", offset: 10, keep: "below" },
      camera: { kind: "orbit", pivot: [10, 5.5, 8.5], yaw: 1, elev: 0.6, zoom: 1 },
      measurement: {
        derive: "clearance",
        clearance: { widthFt: 0.5, heightFt: 0.5, clearanceFt: 0 },
      },
      omissions: [],
    });
    const named = new Set(pin.measurement.obstructions.map((o: any) => o.handle.uniqueId));
    const unnamed = STACK.filter((row) => !named.has(row.uniqueId));
    expect([pin.measurement.verdict, named.size, unnamed.length]).toEqual(["full-blocked", 64, 2]);
    const point = await ok(host, "/pe/history", { kind: "captured", document: DOC });
    await ok(host, "/pe/alternatives", {
      document: DOC,
      point: point.id,
      name: "G",
      pins: [pin.id],
    });
    await host.close();

    // Revision 11 keeps only the boxes the pin did not name; revision 12 drops them too.
    const s11 = sync(11, [...BEFORE, ...unnamed]);
    const s12 = sync(12, BEFORE);
    host = await boot(root, DOC, true, () => pending);
    await imported(state);
    pending = capture(state, DOC, 12, BEFORE);
    await capturedBy(host);
    pending = null;

    const hidden = await call(host, "document.sync.impact", {
      before: s11,
      after: s12,
      document: DOC,
    });
    expect(hidden.departed.map((d: any) => d.uniqueId).sort()).toEqual(
      unnamed.map((row) => row.uniqueId).sort(),
    );
    expect(hidden.affectedAlternatives).toEqual([]);
    const [g] = hidden.otherAlternatives;
    expect(g.checks.map((c: any) => c.verdict)).toEqual(["full-clear"]);
    expect(g.status).toBe("unknown");
    expect(g.unknowns).toEqual([expect.stringMatching(CAP)]);

    // Every box departs: the named ones are findings, and the cap is still disclosed beside them.
    const all = await call(host, "document.sync.impact", { before: s9, after: s12, document: DOC });
    const [affected] = all.affectedAlternatives;
    expect(affected.findings.length).toBeGreaterThan(0);
    expect(affected.unknowns).toEqual(expect.arrayContaining([expect.stringMatching(CAP)]));
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
