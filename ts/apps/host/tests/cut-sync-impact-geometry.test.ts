import { bindWork, SPACE_PROPOSALS_ROUTE } from "@pe/host-contracts/agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { at, boot, call, human, imported, ok, spoolOf, type Host } from "./j10-door.ts";
import { BEFORE, PIPE, beam, capture, sweep } from "./j10-world.ts";
import { basis, digestOf, duct, local2 as document, spool } from "./sync-spool-fixtures.ts";

type Row = typeof beam;
const beamId = { uniqueId: beam.uniqueId, elementId: beam.elementId };

// Keep the digest and the observed geometry in lockstep across both captures. Repeat the
// comparison with Revit closed, using only the restarted desktop host's database and blobs.
async function impacts(beforeRows: Row[], afterRows: Row[], edit = PIPE, digestOnly: Row[] = []) {
  const root = mkdtempSync(join(tmpdir(), "pe-impact-"));
  const state = join(root, "state");
  const sync = (revision: number, rows: Row[]) =>
    spool(spoolOf(state), {
      at: at(revision),
      after: basis(revision, document),
      digest: digestOf([...rows, ...digestOnly], revision, document),
    });
  let host: Host | undefined;
  let pending: unknown;
  const observe = async (server: Host, revision: number, rows: Row[]) => {
    pending = capture(state, document, revision, rows);
    const res = await server.http(
      "/call",
      { key: "revit.detail.space-scene", request: { elementIds: [duct.elementId] } },
      human,
      { document },
    );
    pending = null;
    expect(res.status, res.text).toBe(200);
    return res.json.evidence.observationId;
  };
  try {
    const request = { document, before: sync(9, beforeRows), after: sync(10, afterRows) };
    host = await boot(root, document, true, () => pending);
    await imported(state);
    const observationId = await observe(host, 9, beforeRows);
    const original = await call(host, "space.query", {
      observationId,
      question: sweep([edit.shape.run.start, edit.shape.run.end]),
    });
    const point = await ok(host, "/pe/history", { kind: "captured", document });
    const fork = await ok(host, "/pe/alternatives", { document, point: point.id, name: "Pipe" });
    await ok(host, `/pe/alternatives/${fork.alternativeId}/work`, {
      expectedRevision: 0,
      work: [{ key: bindWork(SPACE_PROPOSALS_ROUTE, document), doc: { edits: [edit] } }],
    });
    const afterId = await observe(host, 10, afterRows);
    const diff = await call(host, "document.sync.compare", {
      before: request.before,
      after: request.after,
    });
    const first = await call(host, "document.sync.impact", request);
    expect(first).toMatchObject({
      moved: diff.moved,
      changed: diff.changed,
      unchanged: diff.unchanged,
    });
    expect(first.observation.observationIds).toEqual([afterId]);
    await host.close();
    host = await boot(root, document, false);
    const restarted = await call(host, "document.sync.impact", request);
    expect(host.wire.count()).toBe(0);
    expect(restarted).toEqual(first);
    return { original: original.answer.verdict, result: restarted };
  } finally {
    await host?.close();
    rmSync(root, { force: true, recursive: true });
  }
}

test("own-cut-astra-sync-small: equal GUIDs without bounds cannot establish unchanged geometry", async () => {
  const { result } = await impacts(BEFORE, BEFORE, PIPE, [{ ...beam, box: null }]);
  expect(result.otherAlternatives).toMatchObject([
    {
      status: "unknown",
      unknowns: [expect.stringMatching(/no bounds/)],
    },
  ]);
}, 60_000);

test("own-cut-astra-sync-small: a same-GUID beam crosses the pipe by 0.003 ft", async () => {
  const rows = (minY: number) => [
    ...BEFORE,
    { ...beam, box: { minX: 14, minY, minZ: 0, maxX: 15, maxY: minY + 1, maxZ: 14 } },
  ];
  const { original, result } = await impacts(rows(15.253), rows(15.247));
  expect(original).toBe("full-clear");
  expect(result).toMatchObject({
    changed: [beamId],
    unchanged: 2,
    affectedAlternatives: [
      {
        findings: [
          {
            ...beamId,
            change: "changed",
            effect: "now-blocks",
            edit: PIPE.id,
            minClearanceFt: -0.003,
          },
        ],
        unknowns: [],
      },
    ],
  });
}, 60_000);

test("own-cut-astra-sync-enclosed: an existing penetration cannot hide an arriving enclosure", async () => {
  const other = { ...beam, uniqueId: "other", elementId: 304 };
  const enclosing = { ...beam, box: { minX: 11, minY: 0, minZ: 0, maxX: 19, maxY: 20, maxZ: 14 } };
  const rows = [...BEFORE, other];
  const { original, result } = await impacts(rows, [...rows, enclosing]);
  expect(original).toBe("full-blocked");
  expect(result).toMatchObject({
    arrived: [beamId],
    affectedAlternatives: [
      {
        findings: [{ ...beamId, change: "arrived", effect: "now-blocks", edit: PIPE.id }],
        checks: [
          {
            verdict: "full-blocked",
            obstructions: expect.arrayContaining(["other", beam.uniqueId]),
          },
        ],
        unknowns: [],
      },
    ],
    otherAlternatives: [],
  });
}, 60_000);

test("own-cut-astra-sync-enclosed: an arriving blocker beyond the witness limit stays unknown", async () => {
  const enclosures = Array.from({ length: 64 }, (_, i) => ({
    ...beam,
    elementId: 400 + i,
    uniqueId: `enclosure-${i}`,
    box: { minX: 11, minY: 0, minZ: 0, maxX: 19, maxY: 20, maxZ: 14 },
  }));
  const rows = [...BEFORE, ...enclosures];
  const { result } = await impacts(rows, [...rows, beam]);
  expect(result.affectedAlternatives).toEqual([]);
  expect(result.otherAlternatives).toMatchObject([
    {
      status: "unknown",
      checks: [{ verdict: "full-blocked" }],
      unknowns: [expect.stringMatching(/could not list every obstruction/)],
    },
  ]);
}, 60_000);

test.each(["Pipes", "Ducts"])(
  "own-cut-astra-sync-round: corner outside round %s clears",
  async (category) => {
    const corner = {
      ...beam,
      box: { minX: 14, minY: 15.22, minZ: 4.22, maxX: 15, maxY: 16.22, maxZ: 5.22 },
    };
    const { result } = await impacts(BEFORE, [...BEFORE, corner], {
      ...PIPE,
      shape: { ...PIPE.shape, category },
    });
    expect(result).toMatchObject({
      arrived: [beamId],
      affectedAlternatives: [],
      otherAlternatives: [
        {
          status: "unaffected",
          checks: [{ verdict: "full-clear", obstructions: [] }],
          unknowns: [],
        },
      ],
    });
  },
  60_000,
);
