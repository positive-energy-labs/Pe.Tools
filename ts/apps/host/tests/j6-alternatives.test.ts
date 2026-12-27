import { mkdtempSync, rmSync } from "node:fs";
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
import { bootSpaceHost, peDbAll } from "./space-host.ts";
import { DOC, FENCE } from "./space-snapshot-fixtures.ts";
import {
  equipmentView,
  groupedSchedule,
  SVZ24_INSTANCES,
} from "../../../packages/host-core/tests/j6-fixtures.ts";

const human = mintContext({ kind: "human", via: "local" });
const q = encodeURIComponent;
const routeState = (route: string) => `/pe/route-state/${route}/apply?target=${q(DOC)}`;

const liveRows = (host: { dbPath: string }) =>
  peDbAll<{ kind: string; revision: number; json: string }>(
    host,
    "SELECT kind, revision, doc_json AS json FROM subject WHERE scope_key LIKE ? ORDER BY kind",
    `%${DOC}`,
  );
const durableRows = (host: { dbPath: string }) => ({
  kv: peDbAll(host, "SELECT ns, key, value FROM kv WHERE ns LIKE 'alternative%' ORDER BY ns, key"),
  subject: peDbAll<{ scope_key: string }>(
    host,
    "SELECT kind, scope_key, revision, doc_json FROM subject ORDER BY scope_key, kind",
  ),
});
const liveDoc = (host: { dbPath: string }, kind: string) =>
  JSON.parse(liveRows(host).find((row) => row.kind === kind)!.json) as {
    targets: Record<string, { edit: { value: unknown } }>;
  };

const boot = (stateRoot: string) =>
  bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: true,
    reply: (key, body) => {
      if (key === "revit.detail.parameter-values") {
        const owners = [groupedSchedule, equipmentView].flatMap((s) =>
          s.rows.flatMap((row) => row.bindings.flatMap((b) => b.targets)),
        );
        const { edits } = body as { edits: { uniqueId: string; parameterId: number }[] };
        return {
          applied: 0,
          dryRun: true,
          documentKey: DOC,
          results: edits.map(({ uniqueId, parameterId }, index) => ({
            index,
            ok: true,
            current: owners.find((o) => o.uniqueId === uniqueId && o.parameterId === parameterId),
          })),
        };
      }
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
    const stageCell = (
      canonical: CanonicalTarget,
      value: string,
      into: { kind: "live" } | { kind: "alternative"; id: string },
      revision: number,
    ) =>
      post(host, "/pe/cells/edit", {
        into,
        edits: [{ target: { at: "parameter", canonical }, value }],
        seen: [{ key: parameterValuesWork(DOC), revision }],
        meta: { gestureId: crypto.randomUUID(), surface: { kind: "route", id: "sheet" } },
      });
    const staged = await stageCell(
      target,
      "6.1 A",
      { kind: "alternative", id: b.alternativeId },
      0,
    );
    expect(staged).toMatchObject({ ok: true, drafts: [{ revision: 1 }] });
    await room("Mech 101 (temp)", 1);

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

    const equipmentAgain = await read(host, equipmentView.scheduleId);
    const live = async (row: number, column: number, value: string) => {
      const { resolutions } = await post(host, "/pe/targets/resolve", {
        document: DOC,
        cells: [{ reading: equipmentAgain, row, column }],
      });
      const [resolution] = resolutions;
      expect(resolution.kind).toBe("target");
      const rows = liveRows(host).find((r) => r.kind === "parameter-values");
      const edited = await stageCell(
        resolution.target as CanonicalTarget,
        value,
        { kind: "live" },
        rows?.revision ?? 0,
      );
      expect(edited.ok).toBe(true);
      return { resolution, revision: edited.drafts[0].revision };
    };
    const hand = await live(4, 1, "5.5 A");
    expect(canonicalTargetKey(hand.resolution.target)).toBe(canonicalTargetKey(target));
    await live(5, 2, "check belt");

    const before = liveRows(host);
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
      chosen: { kind: "value", value: { edit: { value: "6.1 A" } } },
      current: { kind: "value", value: { edit: { value: "5.5 A" } } },
      affected: [...SVZ24_INSTANCES].sort((x, y) => x - y),
    });
    expect(new Set(conflict.occurrences.map((o: { reading: string }) => o.reading))).toEqual(
      new Set([grid, equipment]),
    );
    expect(liveRows(host)).toEqual(before);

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
    const values = liveDoc(host, "parameter-values").targets;
    expect(values[canonicalTargetKey(target)]?.edit.value).toBe("6.1 A");
    expect(Object.values(values).map((v) => v.edit.value)).toContain("check belt");
    expect(host.wire.count()).toBe(wire);
    const takeoffs = liveRows(host).find((r) => r.kind === "takeoffs")!;
    expect(takeoffs).toEqual(before.find((r) => r.kind === "takeoffs"));
    expect(JSON.parse(takeoffs.json).edits["room-1:name"].edit).toMatchObject({
      value: "Mech 101",
    });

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
    const before = durableRows(host);

    const { resolutions } = await post(host, "/pe/targets/resolve", {
      document: DOC,
      cells: [{ reading: grid, row: 1, column: 1 }],
    });
    const refused = await post(host, "/pe/cells/edit", {
      into: { kind: "alternative", id: y.alternativeId },
      edits: [{ target: { at: "parameter", canonical: resolutions[0].target }, value: "6.1 A" }],
      seen: [{ key: parameterValuesWork(DOC), revision: 0 }],
      meta: { gestureId: crypto.randomUUID(), surface: { kind: "route", id: "sheet" } },
    });
    expect(refused.ok).toBe(false);
    expect(refused.cells[0].reason).toContain("another document");
    expect(durableRows(host)).toEqual(before);
    const yAfter = await get(host, `/pe/alternatives/${y.alternativeId}`);
    expect(yAfter).toEqual(y);
    expect(yAfter.latest).toBe(0);

    await post(host, `/pe/alternatives/${y.alternativeId}/adopt`, { expectedRevision: 0 });
    const otherRows = durableRows(host).subject.filter((row) => row.scope_key.includes(other));
    expect(JSON.stringify(otherRows)).not.toContain("type-svz24");
  } finally {
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 120_000);

test("owner-preland-6: HTTP and Timeline report adopted-with-skips", async () => {
  const kind = "adopted-with-skips";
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
    const key = parameterValuesWork(document);
    const target: CanonicalTarget = {
      ownerKind: "element",
      stableTargetId: "duct-1",
      parameterId: -1002001,
      scope: "instance",
    };
    const doc = {
      targets: {
        [canonicalTargetKey(target)]: {
          target,
          name: "Comments",
          edit: { value: "Review", by: "human" },
        },
      },
    };
    const skipped = [{ id: PIPE.id, reason: "spatial-proposal" }];
    await post(host, path + "/work", {
      expectedRevision: 0,
      work: [
        { key, doc },
        { key: bindWork(SPACE_PROPOSALS_ROUTE, document), doc: { edits: [PIPE] } },
      ],
    });
    const before = host.wire.count();
    const published = [{ key, revision: 1 }];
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
    expect(liveRows(host).map((row) => JSON.parse(row.json))).toEqual([doc]);
    expect((await get(host, path)).adoptions).toMatchObject([
      { kind, revision: 1, published, skipped },
    ]);
    const events = (await timeline(host, document)).filter(
      (event) => event.kind === "alternative-adopted",
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.target.adoption).toMatchObject({ kind, revision: 1, published, skipped });
    expect(events[0]?.detail).toContain("parameter-values r1");
    expect(events[0]?.detail).toContain("Spatial proposals not applied: pipe-a");
    expect(host.wire.count()).toBe(before);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a shared alternative remains isolated, announces adoption once, and ignores stamp-only differences", async () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "pe-shared-alt-"));
  const host = await bootSpaceHost({
    stateRoot,
    doc: DOC,
    fence: FENCE,
    sessions: false,
    reply: () => null,
  });
  const key = parameterValuesWork(DOC);
  const events: number[] = [];
  const stop = host.readRuntime.workspace!.subscribe((event) => {
    if (event.route === key.route) events.push(event.revision);
  });
  try {
    const point = await post(host, "/pe/history", { kind: "captured", document: DOC });
    const { alternativeId } = await post(host, "/pe/alternatives", {
      document: DOC,
      point: point.id,
      name: "Option",
    });
    const canonical: CanonicalTarget = {
      ownerKind: "element",
      stableTargetId: "fan-1",
      parameterId: 112,
      scope: "instance",
    };
    const stage = (revision: number, gestureId: string, alternative: boolean) =>
      post(host, "/pe/cells/edit", {
        into: alternative ? { kind: "alternative", id: alternativeId } : { kind: "live" },
        edits: [{ target: { at: "parameter", canonical }, value: "EF-1" }],
        seen: [{ key, revision }],
        meta: { gestureId, surface: { kind: "route", id: "sheet" } },
      });
    expect(await stage(0, "alternative", true)).toMatchObject({
      ok: true,
      drafts: [{ key, revision: 1 }],
    });
    expect(events).toEqual([]);
    expect(liveRows(host)).toEqual([]);
    const adopt = () =>
      post(host, `/pe/alternatives/${alternativeId}/adopt`, { expectedRevision: 1 });
    expect(await adopt()).toMatchObject({ kind: "adopted" });
    await expect.poll(() => events).toEqual([1]);
    expect(liveDoc(host, key.route).targets[canonicalTargetKey(canonical)]?.edit).toMatchObject({
      value: "EF-1",
      by: "human",
      gesture: "alternative",
    });
    expect(await stage(1, "live", false)).toMatchObject({ ok: true });
    expect(await adopt()).toMatchObject({ kind: "nothing-to-adopt" });
    expect(new Set(events)).toEqual(new Set([1, 2]));
    expect(liveDoc(host, key.route).targets[canonicalTargetKey(canonical)]?.edit).toMatchObject({
      gesture: "live",
    });
  } finally {
    stop();
    await host.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
}, 60000);
