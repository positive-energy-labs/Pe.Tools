import { bindFile } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { memoryLanding } from "@pe/runtime";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { removeTestRoot } from "./storage.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { sha256Hex } from "@pe/host-contracts/kinds";
import * as settingFiles from "@pe/host-internal/settings-files";
import * as tiers from "../src/tiered-settings.ts";
import {
  callRouteOver,
  captureStore,
  detachedBridge,
  journalAt,
  sessionView,
  testHostInputs,
} from "./effect-test.ts";
import { contextHeaders } from "./callers.ts";
import { serveRoutes } from "./real-server.ts";
import { fakeT3RunSource } from "./t3-run-source.ts";
import { bindWork } from "@pe/host-contracts/agent";
import { product as ductSystems } from "@pe/duct-systems-contract/product";
import { RouteWorkspace } from "@pe/runtime";
import { hostTimeline } from "../src/reads/work-timeline.ts";
import { approvedPea, human, pea } from "./callers.ts";
import { withInvocationContext } from "@pe/runtime/context";
import { createPeRoutes } from "../src/pe-routes.ts";
import { hostPeDb, hostState } from "../src/host-ownership.ts";

function homeHistory() {
  const root = mkdtempSync(join(tmpdir(), "pe-tier-history-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  const firm = join(root, "firm");
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  mkdirSync(join(firm, "Settings"), { recursive: true });
  const path = join(firm, "Settings", "ducts.json");
  writeFileSync(path, '{"designFriction":0.07}');
  const owner = journalAt(join(root, "actions.json"), Date.now);
  const registrations = [{ spec: ductSystems.work }];
  const workspace = new RouteWorkspace({
    registrations,
    store: {
      getState: async () => null,
      ...memoryLanding(),
      moveState: async () => false,
      setState: async () => {},
    },
  });
  const timeline = hostTimeline(workspace, owner);
  const routes = createPeRoutes({ workspace, registrations, journal: owner });
  const works = [bindWork("duct-systems", documentKeySchema.parse("home-history"))];
  return {
    path,
    read: () => timeline.read(works, "human"),
    save(value: number) {
      const wrote = tiers.writeSettingTier(
        {
          owner: "ducts",
          tier: "firm",
          path: ["designFriction"],
          value,
          expectedSha256: sha256Hex(readFileSync(path)),
        },
        { caller: human },
      );
      if (!wrote.ok) throw Error(wrote.message);
      const row = tiers.homeWriteSource
        .rows({ owner: "ducts", homes: [firm] })
        .findLast((row) => row.path === path && row.sha256 === wrote.sha256);
      if (!row) throw Error("Expected the saved home row");
      return { home: path, sha256: wrote.sha256, label: row.place };
    },
    async step(expected: unknown, caller = human, direction = "undo") {
      const response = await withInvocationContext({ caller }, () =>
        routes.fetch(
          new Request("http://host/pe/route-state/duct-systems/history?target=home-history", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ direction, works, expected }),
          }),
        ),
      );
      return response.json();
    },
    async close() {
      await owner.close();
      vi.unstubAllEnvs();
      await removeTestRoot(root);
    },
  };
}

test("home-write step doors refuse Pea naming a human save, preserving the file", async () => {
  const f = homeHistory();
  try {
    const ref = f.save(0.08),
      caller = pea("foreign-home");
    const before = readFileSync(f.path);
    expect(await f.step(ref, caller)).toMatchObject({ ok: false });
    expect(readFileSync(f.path)).toEqual(before);
    // ST7b-no-author: the source door must guard even when called without the outer selector.
    await expect(tiers.homeWriteSource.step(ref, caller)).rejects.toThrow("Only the save's author");
    expect(readFileSync(f.path)).toEqual(before);
  } finally {
    await f.close();
  }
});

test("home undo consumes the newest write, exposes the older write and explains redo", async () => {
  const f = homeHistory();
  try {
    const older = f.save(0.08),
      latest = f.save(0.09);
    expect(await f.step(latest)).toMatchObject({ ok: true });
    // ST7b-no-consumption-record: successful undo keeps its durable provenance (pe.db home_write).
    const undone = () =>
      hostPeDb()
        .raw.prepare(
          "SELECT seq, undone_at, undone_by_json FROM home_write WHERE path = ? AND sha256 = ?",
        )
        .get(f.path, latest.sha256) as
        | { seq: number; undone_at: string | null; undone_by_json: string | null }
        | undefined;
    expect(undone()).toMatchObject({ undone_at: expect.any(String) });
    expect(JSON.parse(undone()!.undone_by_json!)).toEqual(human);
    expect((await f.read()).undo).toMatchObject(older);
    expect((await f.read()).redo).toBeNull();
    expect((await f.read()).refusal.redo).toContain("redo is not supported");
    // ST7b-silent-redo: the command door carries the same explanation.
    expect(await f.step(latest, human, "redo")).toMatchObject({
      ok: false,
      error: expect.stringContaining("redo is not supported"),
    });
    // Model death after restoration but before the undo was recorded: clear only that mark.
    hostPeDb()
      .raw.prepare("UPDATE home_write SET undone_at = NULL, undone_by_json = NULL WHERE seq = ?")
      .run(undone()!.seq);
    expect((await f.read()).undo).toMatchObject(older);
    expect(await f.step(older)).toMatchObject({ ok: true });
    expect((await f.read()).undo).toBeNull();
  } finally {
    await f.close();
  }
});

test("home Timeline refuses undo when the prior blob is missing", async () => {
  const f = homeHistory();
  try {
    const prior = readFileSync(f.path);
    const ref = f.save(0.08);
    expect((await f.read()).rows).toContainEqual(
      expect.objectContaining({ path: f.path, undoable: true }),
    );
    rmSync(join(hostState().blobs, "sha256", sha256Hex(prior)));
    // ST7b-ignore-missing-blob: deleting the rested check must make this flag lie.
    expect((await f.read()).rows).toContainEqual(
      expect.objectContaining({ path: f.path, undoable: false }),
    );
    expect((await f.read()).refusal.undo).toContain("prior bytes are unavailable");
    expect(sha256Hex(readFileSync(f.path))).toBe(ref.sha256);
  } finally {
    await f.close();
  }
});

test("Pea's first home write records its caller and refuses undo with a reason, keeping the file", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-tier-first-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  const firm = join(root, "firm");
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  mkdirSync(firm, { recursive: true });
  const owner = journalAt(join(root, "actions.json"), Date.now);
  const t3 = fakeT3RunSource();
  const server = await serveRoutes(
    callRouteOver(owner, captureStore(join(root, "captures"))).pipe(Layer.provide(testHostInputs)),
    detachedBridge(),
    undefined,
    undefined,
    t3.resolve,
  );
  const caller = approvedPea("tier-first");
  if (caller.kind !== "pea" || !caller.run) throw Error("Expected a Pea fixture caller");
  try {
    const headers = {
      "content-type": "application/json",
      ...t3.bearerHeaders({
        thread: caller.thread,
        turn: caller.run.turn,
        ancestors:
          caller.root &&
          (caller.root.thread !== caller.run.thread || caller.root.turn !== caller.run.turn)
            ? [caller.root]
            : [],
      }),
    };
    const id = randomUUID();
    const posted = await fetch(`${server.base}/actions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id,
        key: "settings.tiers.write",
        target: { kind: "host" },
        input: {
          owner: "ducts",
          tier: "firm",
          path: ["designFriction"],
          value: 0.08,
          expectedSha256: null,
        },
      }),
    });
    expect(posted.status, await posted.clone().text()).toBeLessThan(300);
    const [receipt] = await (
      await fetch(`${server.base}/actions?id=${id}&wait=10000`, { headers })
    ).json();
    expect(receipt).toMatchObject({ state: "succeeded", result: { priorSha256: null } });
    const wrote = z.object({ path: z.string(), sha256: z.string() }).parse(receipt.result);
    const before = readFileSync(wrote.path);
    const workspace = new RouteWorkspace({
      registrations: [{ spec: ductSystems.work }],
      store: {
        getState: async () => null,
        ...memoryLanding(),
        moveState: async () => false,
        setState: async () => {},
      },
    });
    const timeline = hostTimeline(workspace, owner);
    const works = [bindWork("duct-systems", documentKeySchema.parse("first-write"))];
    const shown = await timeline.read(works, "pea");
    // Mutant ST7a-human-stamp: replace the saved Caller with a human.
    expect(shown.rows).toContainEqual(
      expect.objectContaining({
        kind: "home-write",
        path: wrote.path,
        by: expect.objectContaining({ kind: "pea", thread: caller.thread }),
        undoable: false,
      }),
    );
    // Mutant ST7a-first-write: offer undo when no prior bytes exist.
    expect(shown.undo).toBeNull();
    expect(shown.refusal.undo).toContain("file was new");
    expect(
      await timeline.step(
        {
          direction: "undo",
          works,
          expected: { home: wrote.path, sha256: wrote.sha256, label: "first" },
        },
        caller,
        "pea",
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("file was new") });
    expect(readFileSync(wrote.path)).toEqual(before);
  } finally {
    await server.close();
    await owner.close();
    vi.unstubAllEnvs();
    // The capture store is test-scoped (closed after this body); the temp-root owner removes `root`.
  }
});

// Mutant H9-target: drop the prepared tier path check; identical hashes allow a write to the wrong home.
test.each(["project pointer", "document fence"] as const)(
  "/actions refuses a tier write when the %s changes after binding",
  async (changedFact) => {
    const root = mkdtempSync(join(tmpdir(), "pe-tier-target-"));
    const firm = join(root, "04 PE Software Files", "Pe.Tools");
    mkdirSync(firm, { recursive: true });
    const prior = Buffer.from('{"criteria":{"allowanceInWg":{"return":0.2}}}');
    const paths = ["before", "after"].map((name) => {
      const home = join(root, "Projects", name, "Pe.Tools");
      mkdirSync(join(home, "Settings"), { recursive: true });
      const path = join(home, "Settings", "ducts.json");
      writeFileSync(path, prior);
      return path;
    });
    vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
    vi.stubEnv("PE_TOOLS_PRODUCT_HOME", join(root, "user"));
    const document = {
      openId: "doc",
      key: fixtureDocumentKey("fixture/doc"),
      fence: fixtureFence({ openId: "doc" }),
      projectHome: "Projects/before",
    };
    const act = { kind: "document" as const, key: document.key, fence: document.fence };
    const bridge = detachedBridge({
      list: Effect.sync(() => [
        sessionView({
          connected: true,
          sessionId: "fixture",
          state: { openDocuments: [document] },
        }),
      ]),
    });
    const owner = journalAt(join(root, "actions.json"), Date.now);
    const original = settingFiles.readSettingTiers;
    let changed = false;
    const gate = vi.spyOn(settingFiles, "readSettingTiers").mockImplementation((...args) => {
      const result = original(...args);
      // The bind captured the first path. Change the model before execution can resolve it again.
      if (!changed) {
        if (changedFact === "project pointer") document.projectHome = "Projects/after";
        else {
          document.openId = "reopened";
          document.fence = fixtureFence({ openId: document.openId });
        }
        changed = true;
      }
      return result;
    });
    const server = await serveRoutes(
      callRouteOver(owner, captureStore(join(root, "captures"))).pipe(
        Layer.provide(testHostInputs),
      ),
      bridge,
    );
    try {
      const id = randomUUID();
      const headers = { "content-type": "application/json", ...contextHeaders() };
      const posted = await fetch(`${server.base}/actions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id,
          key: "settings.tiers.write",
          target: act,
          input: {
            owner: "ducts",
            tier: "project",
            path: ["criteria", "allowanceInWg", "return"],
            value: 0.35,
            expectedSha256: sha256Hex(prior),
          },
        }),
      });
      expect(posted.status, await posted.clone().text()).toBeLessThan(300);
      const [receipt] = await (
        await fetch(`${server.base}/actions?id=${id}&wait=10000`, { headers })
      ).json();
      expect(changed).toBe(true);
      expect(receipt.prepared).toMatchObject({ state: "ready", value: { settingPath: paths[0] } });
      expect(receipt.effects).toContainEqual({ kind: "file", path: paths[0] });
      if (changedFact === "project pointer") {
        expect(receipt, JSON.stringify(receipt)).toMatchObject({
          refusal: { kind: "stale" },
          outcome: { state: "stale", reason: expect.stringContaining("changed") },
        });
        expect(receipt.outcome.recovery).not.toBe("retry");
      } else
        expect(receipt, JSON.stringify(receipt)).toMatchObject({
          state: "failed",
          status: 409,
          error: expect.stringContaining("admitted opening is unavailable"),
        });
      for (const path of paths) expect(readFileSync(path)).toEqual(prior);
    } finally {
      gate.mockRestore();
      await server.close();
      await owner.close();
      vi.unstubAllEnvs();
      // The capture store is test-scoped (closed after this body); the temp-root owner removes `root`.
    }
  },
);

test("atomic multi-binding save refuses a stale base SHA without writing the file or adding a home_write row", async () => {
  const f = homeHistory();
  try {
    const initialSha = sha256Hex(readFileSync(f.path));
    const fresh = tiers.writeSettingTier(
      {
        owner: "ducts",
        tier: "firm",
        changes: [
          { path: ["criteria", "allowanceInWg", "return"], value: 0.25 },
          { path: ["designFriction"], value: 0.085 },
        ],
        expectedSha256: initialSha,
      },
      { caller: human },
    );
    expect(fresh).toMatchObject({ ok: true, priorSha256: initialSha });
    const afterFresh = readFileSync(f.path);
    const countForPath = () =>
      (
        hostPeDb()
          .raw.prepare("SELECT COUNT(*) AS count FROM home_write WHERE path = ?")
          .get(f.path) as { count: number }
      ).count;
    const countAll = () =>
      (
        hostPeDb().raw.prepare("SELECT COUNT(*) AS count FROM home_write").get() as {
          count: number;
        }
      ).count;
    expect(countForPath()).toBe(1);
    const totalAfterFresh = countAll();

    const stale = tiers.writeSettingTier(
      {
        owner: "ducts",
        tier: "firm",
        changes: [
          { path: ["criteria", "allowanceInWg", "return"], value: 0.55 },
          { path: ["designFriction"], value: 0.11 },
        ],
        expectedSha256: initialSha,
      },
      { caller: human },
    );
    expect(stale).toMatchObject({
      ok: false,
      status: 409,
      message: expect.stringContaining("changed since it was read"),
    });
    expect(readFileSync(f.path)).toEqual(afterFresh);
    expect(countForPath()).toBe(1);
    expect(countAll()).toBe(totalAfterFresh);
  } finally {
    await f.close();
  }
});

test("atomic multi-binding save resolves on the /settings Timeline and Undo restores exact bytes with one updated row", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-settings-timeline-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  const firm = join(root, "firm");
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  mkdirSync(join(firm, "Settings"), { recursive: true });
  const path = join(firm, "Settings", "ducts.json");
  const initialBytes = Buffer.from(
    '{\n  "criteria": {\n    "allowanceInWg": {\n      "return": 0.2\n    }\n  },\n  "designFriction": 0.08\n}\n',
    "utf8",
  );
  writeFileSync(path, initialBytes);
  const owner = journalAt(join(root, "actions.json"), Date.now);
  // /settings has no RouteWorkspace registration (Settings stays off useWork()).
  const registrations = [{ spec: ductSystems.work }];
  const workspace = new RouteWorkspace({
    registrations,
    store: {
      getState: async () => null,
      ...memoryLanding(),
      moveState: async () => false,
      setState: async () => {},
    },
  });
  const timeline = hostTimeline(workspace, owner);
  const routes = createPeRoutes({ workspace, registrations, journal: owner });
  const settingsWorks = [bindFile({ home: "firm", path: "Settings/ducts.json" })];
  try {
    const wrote = tiers.writeSettingTier(
      {
        owner: "ducts",
        tier: "firm",
        changes: [
          { path: ["criteria", "allowanceInWg", "return"], value: 0.35 },
          { path: ["designFriction"], value: 0.095 },
        ],
        expectedSha256: sha256Hex(initialBytes),
      },
      { caller: human },
    );
    expect(wrote).toMatchObject({ ok: true });
    if (!wrote.ok) throw Error(wrote.message);

    const shown = await timeline.read(settingsWorks, "human");
    expect(shown.undo).toMatchObject({ home: path, sha256: wrote.sha256 });
    expect(shown.refusal.undo).toBeNull();
    expect(shown.rows).toContainEqual(
      expect.objectContaining({
        kind: "home-write",
        owner: "ducts",
        path,
        sha256: wrote.sha256,
        undoable: true,
      }),
    );

    const undoResponse = await withInvocationContext({ caller: human }, () =>
      routes.fetch(
        new Request("http://host/pe/route-state/settings/history?file=firm/Settings/ducts.json", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ direction: "undo", works: settingsWorks, expected: shown.undo }),
        }),
      ),
    );
    expect(await undoResponse.json()).toMatchObject({ ok: true });
    expect(readFileSync(path)).toEqual(initialBytes);

    const ledgerRows = hostPeDb()
      .raw.prepare(
        "SELECT seq, sha256, undone_at, undone_by_json FROM home_write WHERE path = ? ORDER BY seq ASC",
      )
      .all(path) as {
      seq: number;
      sha256: string;
      undone_at: string | null;
      undone_by_json: string | null;
    }[];
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0]).toMatchObject({
      sha256: wrote.sha256,
      undone_at: expect.any(String),
    });
    expect(JSON.parse(ledgerRows[0]!.undone_by_json!)).toEqual(human);
    expect((await timeline.read(settingsWorks, "human")).undo).toBeNull();
  } finally {
    await owner.close();
    vi.unstubAllEnvs();
    await removeTestRoot(root);
  }
});
