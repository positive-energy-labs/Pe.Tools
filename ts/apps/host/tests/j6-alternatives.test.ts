/**
 * J6 · Fork a decision, through the real desktop host doors: a loopback host over its own on-disk
 * pe.db, cache and CAS, a scripted Revit wire that answers two schedule readings and counts every
 * exchange, and a second boot over the same state after the disposable cache is deleted.
 *
 * Live Work is checked straight from pe.db (`subject` rows), never through the doors under test.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindWork,
  SPACE_PROPOSALS_ROUTE,
  parameterValuesWork,
  canonicalTargetKey,
  documentKeySchema,
  type CanonicalTarget,
} from "@pe/host-contracts/agent";
import { expect, test } from "vite-plus/test";
import { mintContext } from "../src/page-identity.ts";
import { PIPE } from "./j10-world.ts";
import { timeline } from "./j10-door.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE } from "./space-snapshot-fixtures.ts";
import {
  equipmentView,
  groupedSchedule,
  SVZ24_INSTANCES,
} from "../../../packages/host-core/tests/j6-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const q = encodeURIComponent;
const routeState = (route: string) => `/pe/route-state/${route}/apply?target=${q(DOC)}`;

/** The host keeps `pe.db` in its service folder under the state root. */
const peDb = (stateDir: string) => {
  const found = readdirSync(stateDir, { recursive: true, encoding: "utf8" }).filter(
    (path) => path.endsWith("pe.db") && (path === "pe.db" || path.endsWith("/pe.db")),
  );
  expect(found).toHaveLength(1);
  return join(stateDir, found[0]!);
};

/** Every live Work row of the document, exactly as pe.db holds it. */
const liveRows = (stateDir: string) => {
  const db = new DatabaseSync(peDb(stateDir), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT kind, revision, doc_json AS json FROM subject WHERE scope_key LIKE ? ORDER BY kind",
      )
      .all(`%${DOC}`) as { kind: string; revision: number; json: string }[];
  } finally {
    db.close();
  }
};
/** Every alternative row and every live Work row: what a refused stage must leave byte-identical. */
const durableRows = (stateDir: string) => {
  const db = new DatabaseSync(peDb(stateDir), { readOnly: true });
  try {
    return {
      kv: db
        .prepare("SELECT ns, key, value FROM kv WHERE ns LIKE 'alternative%' ORDER BY ns, key")
        .all(),
      subject: db
        .prepare("SELECT kind, scope_key, revision, doc_json FROM subject ORDER BY scope_key, kind")
        .all(),
    };
  } finally {
    db.close();
  }
};
const liveDoc = (stateDir: string, kind: string) =>
  JSON.parse(liveRows(stateDir).find((row) => row.kind === kind)!.json) as {
    targets: Record<string, { value: unknown }>;
  };

const boot = (stateRoot: string) =>
  bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key, body) => {
      if (key !== "revit.detail.schedules") return null;
      const ids = (body as { query?: { scheduleIds?: number[] } }).query?.scheduleIds ?? [];
      const snapshot = ids[0] === groupedSchedule.scheduleId ? groupedSchedule : equipmentView;
      return { documentTitle: "Fixture", entries: [snapshot] };
    },
  });

type Host = Awaited<ReturnType<typeof boot>>;
const read = async (host: Host, scheduleId: number) => {
  const res = await host.http(
    "/schedules/readings",
    { key: "schedule.grid.snapshot", input: { scheduleId } },
    human,
    { document: DOC },
  );
  expect(res.status, res.text).toBe(200);
  return res.json.id as string;
};
const post = async (host: Host, path: string, body: unknown, status = 200) => {
  const res = await host.http(path, body, human);
  expect(res.status, res.text).toBe(status);
  return res.json;
};
const get = async (host: Host, path: string) => {
  const res = await host.get(path, human);
  expect(res.status).toBe(200);
  return JSON.parse(new TextDecoder().decode(res.bytes));
};

test("J6 through the host doors: fork, evict, restart, conflict, resolve, adopt; Restore stays separate", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-j6-"));
  let host = await boot(stateRoot);
  try {
    // ── Two views of one project, read once; a takeoffs Work edit and a staged note. ──
    const grid = await read(host, groupedSchedule.scheduleId);
    const equipment = await read(host, equipmentView.scheduleId);
    const room = (value: string, expectedRevision: number) =>
      post(host, routeState("takeoffs"), {
        patches: [{ path: ["edits", "room-1:name", "edit"], value: { value } }],
        expectedRevision,
        press: crypto.randomUUID(),
      });
    await room("Mech 101", 0);
    const resolved = await post(host, "/pe/targets/resolve", {
      document: DOC,
      cells: [
        { reading: grid, row: 1, column: 1 },
        { reading: grid, row: 1, column: 3 },
        { reading: grid, row: 3, column: 1 },
      ],
      views: [equipment],
    });
    const [mca, varies, missing] = resolved.resolutions;
    expect(mca.kind).toBe("target");
    expect(mca.affected).toEqual([...SVZ24_INSTANCES].sort((a, b) => a - b));
    expect(varies).toMatchObject({ kind: "refused", code: "grouped-varies" });
    expect(missing).toMatchObject({ kind: "refused", code: "parameter-missing" });
    const target = mca.target as CanonicalTarget;

    const point = await post(host, "/pe/history", { kind: "captured", document: DOC });

    // ── Three named layouts from the one point; B stages the MCA through the grouped view. ──
    const fork = (name: string) =>
      post(host, "/pe/alternatives", {
        document: DOC,
        point: point.id,
        name,
        readings: [grid, equipment],
      });
    const a = await fork("Layout A");
    const b = await fork("Layout B");
    const c = await fork("Layout C");
    const staged = await post(host, "/pe/targets/stage", {
      document: DOC,
      cell: { reading: grid, row: 1, column: 1 },
      value: "6.1 A",
      into: { kind: "alternative", alternativeId: b.alternativeId, expectedRevision: 0 },
    });
    expect(staged.revision).toBe(1);
    // A cached reading never stages into a grouped `<varies>` row.
    const refusedStage = await post(
      host,
      "/pe/targets/stage",
      {
        document: DOC,
        cell: { reading: grid, row: 1, column: 3 },
        value: "AHU-9",
        into: { kind: "live", expectedRevision: 0 },
      },
      409,
    );
    expect(refusedStage.error.code).toBe("target.refused");
    expect(refusedStage.error.details.resolution.code).toBe("grouped-varies");
    await room("Mech 101 (temp)", 1);

    // ── Restart with the disposable cache gone: readings are evidence, not Work. ──
    await host.close();
    for (const name of ["cache.db", "cache.db-wal", "cache.db-shm"])
      rmSync(join(host.stateDir, name), { force: true });
    host = await boot(stateRoot);
    const gone = await host.http(
      "/schedules/readings",
      { key: "schedule.grid.saved", input: { id: grid } },
      human,
    );
    expect(gone.status).not.toBe(200);
    const listed = await get(host, `/pe/alternatives?document=${q(DOC)}`);
    expect(listed.alternatives.map((x: { name: string }) => x.name).sort()).toEqual([
      "Layout A",
      "Layout B",
      "Layout C",
    ]);

    // ── Restore, the existing single-route door, still restores one Work from the point. ──
    const restored = await host.http(
      routeState("takeoffs"),
      {
        patches: [{ path: ["edits", "room-1:name", "edit"], value: { value: "Mech 101" } }],
        expectedRevision: 2,
        press: crypto.randomUUID(),
      },
      human,
      undefined,
      { "x-pe-history-point": point.id, "x-pe-history-restore": point.id },
    );
    expect(restored.status, restored.text).toBe(200);

    // ── By hand through the second view (re-read): the same target, and an unrelated note. ──
    const equipmentAgain = await read(host, equipmentView.scheduleId);
    const live = async (row: number, column: number, value: string) => {
      const rows = liveRows(host.stateDir).find((r) => r.kind === "parameter-values");
      return post(host, "/pe/targets/stage", {
        document: DOC,
        cell: { reading: equipmentAgain, row, column },
        value,
        into: { kind: "live", expectedRevision: rows?.revision ?? 0 },
      });
    };
    const hand = await live(4, 1, "5.5 A");
    expect(canonicalTargetKey(hand.resolution.target)).toBe(canonicalTargetKey(target));
    await live(5, 2, "check belt");

    // ── Adopt B: the exact conflict, no partial write, no Revit call. ──
    const before = liveRows(host.stateDir);
    const wire = host.wire.count();
    const adopt = (resolutions: unknown[], status: number) =>
      post(
        host,
        `/pe/alternatives/${b.alternativeId}/adopt`,
        { expectedRevision: 1, resolutions },
        status,
      );
    const { error } = await adopt([], 409);
    expect(error.code).toBe("alternative.conflicts");
    const refused = error.details;
    expect(refused.kind).toBe("conflicts");
    expect(refused.conflicts).toHaveLength(1);
    const [conflict] = refused.conflicts;
    expect(conflict).toMatchObject({
      target,
      base: { kind: "absent" },
      chosen: { kind: "value", value: { value: "6.1 A" } },
      current: { kind: "value", value: { value: "5.5 A" } },
      affected: [...SVZ24_INSTANCES].sort((x, y) => x - y),
    });
    // The conflict names both views from B's own evidence, though the cache lost them.
    expect(new Set(conflict.occurrences.map((o: { reading: string }) => o.reading))).toEqual(
      new Set([grid, equipment]),
    );
    expect(liveRows(host.stateDir)).toEqual(before);

    // ── Resolve explicitly and retry. ──
    const adopted = await adopt(
      [
        {
          work: conflict.work,
          path: conflict.path,
          current: conflict.current,
          take: { kind: "chosen" },
        },
      ],
      200,
    );
    expect(adopted.kind).toBe("adopted");
    const values = liveDoc(host.stateDir, "parameter-values").targets;
    expect(values[canonicalTargetKey(target)]?.value).toBe("6.1 A");
    expect(Object.values(values).map((v) => v.value)).toContain("check belt");
    expect(host.wire.count()).toBe(wire);
    // Takeoffs keeps its restored value: adoption never touched Work B left alone.
    const takeoffs = liveRows(host.stateDir).find((r) => r.kind === "takeoffs")!;
    expect(takeoffs).toEqual(before.find((r) => r.kind === "takeoffs"));
    expect(JSON.parse(takeoffs.json).edits["room-1:name"].edit).toMatchObject({
      value: "Mech 101",
    });

    // ── The fork and its siblings stand. ──
    const bAfter = await get(host, `/pe/alternatives/${b.alternativeId}`);
    expect(bAfter.revision).toBe(1);
    expect(bAfter.adoptions).toHaveLength(1);
    expect(bAfter.gaps).toEqual([]);
    for (const sibling of [a, c]) {
      const again = await get(host, `/pe/alternatives/${sibling.alternativeId}`);
      expect({ ...again, latest: 0 }).toEqual({ ...sibling, latest: 0 });
    }
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

test("J6 stage: a reading of one document never writes into another document's alternative", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-j6-"));
  const host = await boot(stateRoot);
  const other = documentKeySchema.parse("doc-other-offline");
  try {
    const grid = await read(host, groupedSchedule.scheduleId);
    const point = await post(host, "/pe/history", { kind: "captured", document: other });
    const y = await post(host, "/pe/alternatives", {
      document: other,
      point: point.id,
      name: "Other Y",
    });
    const before = durableRows(host.stateDir);

    const { error } = await post(
      host,
      "/pe/targets/stage",
      {
        document: DOC,
        cell: { reading: grid, row: 1, column: 1 },
        value: "6.1 A",
        into: { kind: "alternative", alternativeId: y.alternativeId, expectedRevision: 0 },
      },
      409,
    );
    expect(error.details).toMatchObject({ problem: "selection.document-mismatch", status: 409 });
    // Refused before any write: no revision, no evidence, no Work row moved.
    expect(durableRows(host.stateDir)).toEqual(before);
    const yAfter = await get(host, `/pe/alternatives/${y.alternativeId}`);
    expect(yAfter).toEqual(y);
    expect(yAfter.latest).toBe(0);

    // Adopting Y now carries nothing of DOC into the other document's live Work.
    await post(host, `/pe/alternatives/${y.alternativeId}/adopt`, { expectedRevision: 0 });
    const otherRows = durableRows(host.stateDir).subject.filter((row) =>
      String((row as { scope_key: string }).scope_key).includes(other),
    );
    expect(JSON.stringify(otherRows)).not.toContain("type-svz24");
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

for (const kind of ["nothing-to-adopt", "adopted", "adopted-with-skips"] as const) {
  test(`owner-preland-6: HTTP and Timeline report ${kind}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "pe-adopt-"));
    const host = await boot(root);
    try {
      const document = documentKeySchema.parse(DOC);
      const point = await post(host, "/pe/history", { kind: "captured", document });
      const { alternativeId } = await post(host, "/pe/alternatives", {
        document,
        point: point.id,
        name: kind,
        pins: [],
      });
      const path = `/pe/alternatives/${alternativeId}`;
      const work = kind !== "nothing-to-adopt";
      const key = parameterValuesWork(document);
      const target: CanonicalTarget = {
        ownerKind: "element",
        stableTargetId: "duct-1",
        parameterId: -1002001,
        scope: "instance",
      };
      const doc = {
        targets: { [canonicalTargetKey(target)]: { target, name: "Comments", value: "Review" } },
      };
      const mixed = kind === "adopted-with-skips";
      const skipped = kind === "adopted" ? [] : [{ id: PIPE.id, reason: "spatial-proposal" }];
      await post(host, path + "/work", {
        expectedRevision: 0,
        work: [
          ...(work ? [{ key, doc }] : []),
          ...(skipped.length
            ? [{ key: bindWork(SPACE_PROPOSALS_ROUTE, document), doc: { edits: [PIPE] } }]
            : []),
        ],
      });
      const before = host.wire.count();
      const published = work ? [{ key, revision: 1 }] : [];
      const result = await post(host, path + "/adopt", { expectedRevision: 1 });
      expect(result).toEqual({
        kind,
        alternative: { alternativeId, revision: 1 },
        published,
        skipped,
      });
      expect(await post(host, path + "/adopt", { expectedRevision: 1 })).toMatchObject({
        kind: "nothing-to-adopt",
        published: [],
        skipped,
      });
      expect(liveRows(host.stateDir).map((row) => JSON.parse(row.json))).toEqual(work ? [doc] : []);
      expect((await get(host, path)).adoptions).toMatchObject(
        work ? [{ kind, revision: 1, published, skipped }] : [],
      );
      const events = (await timeline(host, document)).filter(
        (event) => event.kind === "alternative-adopted",
      );
      expect(events).toHaveLength(work ? 1 : 0);
      if (work) {
        expect(events[0]?.target.adoption).toMatchObject({ kind, revision: 1, published, skipped });
        expect(events[0]?.detail).toContain("parameter-values r1");
      }
      if (mixed) expect(events[0]?.detail).toContain("Spatial proposals not applied: pipe-a");
      expect(host.wire.count()).toBe(before);
    } finally {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
