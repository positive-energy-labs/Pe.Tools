import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { actionStatusSchema, bindFile, type Caller, type WorkKey } from "@pe/host-contracts/agent";
import { projectHomeAcceptance } from "@pe/host-contracts/product-paths";
import { sha256Hex } from "@pe/host-contracts/kinds";
import { projectSettingsHomeId, tierHome } from "@pe/host-internal/settings-files";
import { memoryLanding, RouteWorkspace } from "@pe/runtime";
import { withInvocationContext } from "@pe/runtime/context";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { applyHomeFile, homeFileKind } from "../src/home-apply.ts";
import { hostPeDb, hostState } from "../src/host-ownership.ts";
import { createPeRoutes } from "../src/pe-routes.ts";
import { hostTimeline } from "../src/reads/work-timeline.ts";
import { writeSettingTier } from "../src/tiered-settings.ts";
import { fileHomes } from "../src/file-homes.ts";
import { human } from "./callers.ts";
import { removeTestRoot } from "./storage.ts";

/** A user home with `Settings/ducts.json`, and the host's `pe.db` beside it. */
function userHome() {
  const root = mkdtempSync(join(tmpdir(), "pe-file-apply-"));
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", join(root, "firm"));
  const home = tierHome("user", null).home!;
  mkdirSync(join(home, "Settings"), { recursive: true });
  const path = join(home, "Settings", "ducts.json");
  writeFileSync(path, '{"designFriction":0.07}');
  const file = homeFileKind.in(hostState().home({ root: home, tier: "user" }), [
    "Settings",
    "ducts.json",
  ]);
  const rows = () =>
    hostPeDb().raw.prepare("SELECT sha256, prior_sha256 FROM home_write WHERE path = ?").all(path);
  const leftovers = () =>
    readdirSync(join(home, "Settings")).filter((name) => name !== "ducts.json");
  const apply = {
    place: "ducts",
    home,
    owner: "ducts",
    tier: "user",
    by: human,
    at: "now",
  } as const;
  return {
    root,
    home,
    path,
    file,
    rows,
    leftovers,
    apply,
    async close() {
      vi.unstubAllEnvs();
      await removeTestRoot(root);
    },
  };
}

test("apply(file) refuses a drifted file: nothing is written, recorded or left behind", async () => {
  const f = userHome();
  try {
    const before = readFileSync(f.path);
    const wrote = applyHomeFile(f.file, '{"designFriction":0.09}', "0".repeat(64), f.apply);
    expect(wrote).toMatchObject({ ok: false, kind: "conflict", actualSha256: sha256Hex(before) });
    expect(readFileSync(f.path)).toEqual(before);
    expect(f.rows()).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("apply(file) records its home_write row before the rename: a failed record lands nothing", async () => {
  const f = userHome();
  try {
    const before = readFileSync(f.path);
    const db = hostPeDb();
    db.raw.exec("ALTER TABLE home_write RENAME TO home_write_away");
    try {
      expect(() =>
        applyHomeFile(f.file, '{"designFriction":0.09}', sha256Hex(before), f.apply),
      ).toThrow(/home_write/);
    } finally {
      db.raw.exec("ALTER TABLE home_write_away RENAME TO home_write");
    }
    // The temp file held the bytes; the refused record kept them from publishing.
    expect(readFileSync(f.path)).toEqual(before);
    expect(f.leftovers()).toEqual([]);
    expect(f.rows()).toEqual([]);

    const bytes = '{"designFriction":0.09}';
    const wrote = applyHomeFile(f.file, bytes, sha256Hex(before), f.apply);
    expect(wrote).toMatchObject({ ok: true, sha256: sha256Hex(bytes) });
    expect(readFileSync(f.path, "utf8")).toBe(bytes);
    expect(f.rows()).toEqual([{ sha256: sha256Hex(bytes), prior_sha256: sha256Hex(before) }]);
  } finally {
    await f.close();
  }
});

test("Work undo stops at the landing barrier; past it, the home_write restore applies", async () => {
  const f = userHome();
  try {
    // `ducts` design friction is a firm setting: its file Work is the firm home's file.
    mkdirSync(join(f.root, "firm", "Settings"), { recursive: true });
    const firm = tierHome("firm", null).home!;
    const path = join(firm, "Settings", "ducts.json");
    writeFileSync(path, '{"designFriction":0.07}');
    const key = bindFile({ home: "firm", path: "Settings/ducts.json" });
    const registrations = [
      {
        spec: {
          route: "settings",
          scopeKind: "file" as const,
          title: "Settings",
          description: "Proof",
          schema: z.object({ a: z.number().default(0) }),
        },
      },
    ];
    const saved = new Map<string, unknown>();
    const workspace = new RouteWorkspace({
      registrations,
      store: {
        ...memoryLanding(),
        moveState: async () => false,
        getState: async ({ targetKey }) => structuredClone(saved.get(targetKey) ?? null),
        setState: async ({ targetKey, value }) => void saved.set(targetKey, structuredClone(value)),
      },
    });
    const receipts: unknown[] = [];
    const journal = async () => receipts.map((value) => actionStatusSchema.parse(value));
    const routes = createPeRoutes({ workspace, timelineReceipts: journal, registrations });
    const post = async (verb: "apply" | "history", body: unknown, caller: Caller = human) => {
      const response = await withInvocationContext({ caller }, () =>
        routes.fetch(
          new Request(`http://host/pe/route-state/settings/${verb}?file=firm/Settings/ducts.json`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      );
      return (await response.json()) as Record<string, unknown>;
    };
    const works: WorkKey[] = [key];
    const read = () => hostTimeline(workspace, journal).read(works, "human");

    // A staged edit, then the Apply that lands it: the receipt consumed the edit (the barrier).
    const edit = await post("apply", {
      patches: [{ path: ["a"], value: 5 }],
      expectedRevision: 0,
      press: "press-1",
      label: "a=5",
    });
    expect(edit).toMatchObject({ ok: true });
    const revision = (edit.write as { revision: number }).revision;
    receipts.push({
      id: "landed-1",
      key: "settings.write",
      state: "succeeded",
      result: {},
      caller: human,
      basis: null,
      target: { kind: "host" },
      input: {},
      startedAt: "2026-12-11T12:00:00Z",
      effects: [{ kind: "file", path }],
      consumes: [
        {
          kind: "work",
          probe: { handle: { key, revision }, paths: [["a"]] },
          expected: { a: 5 },
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 3));
    const wrote = writeSettingTier(
      {
        owner: "ducts",
        tier: "firm",
        path: ["designFriction"],
        value: 0.09,
        expectedSha256: sha256Hex(readFileSync(path)),
      },
      { caller: human },
    );
    if (!wrote.ok) throw Error(wrote.message);

    // The newest step is the home write: undo restores the file's prior bytes.
    const shown = (await read()).undo;
    expect(shown).toMatchObject({ home: path, sha256: wrote.sha256 });
    expect(await post("history", { direction: "undo", works, expected: shown })).toMatchObject({
      ok: true,
    });
    expect(readFileSync(path, "utf8")).toBe('{"designFriction":0.07}');

    // Past the restore, the Work edit the Apply consumed is behind its barrier: no undo is offered.
    const after = await read();
    expect(after.undo).toBeNull();
    expect(after.refusal.undo).toContain("landed-1");
    expect(((await workspace.view(key, "settings"))!.doc as { a: number }).a).toBe(5);
  } finally {
    await f.close();
  }
});

test("a project home binds only when an open model's accepted project home has that id", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-project-home-"));
  const firm = join(root, "Drive", "Firm");
  vi.stubEnv("PE_TOOLS_PRODUCT_HOME", root);
  vi.stubEnv("PE_TOOLS_SHARED_ROOT", firm);
  try {
    // The shared drive root is the firm home's grandparent; a pointer is relative to it.
    mkdirSync(join(root, "Projects", "Tower"), { recursive: true });
    mkdirSync(firm, { recursive: true });
    const pointer = "Projects/Tower";
    const accepted = projectHomeAcceptance(pointer);
    expect(accepted.kind, JSON.stringify(accepted)).toBe("bound");
    const id = projectSettingsHomeId(pointer)!;
    const home = `project:${id}` as const;
    // Resolved: the open model names this project home.
    expect(await fileHomes(() => [{ projectHome: pointer }]).resolve(home)).toBe(
      tierHome("project", pointer).home,
    );
    // Unresolved: no open model, or one whose project home is another, refuses at bind.
    expect(await fileHomes(() => []).resolve(home)).toBeNull();
    expect(await fileHomes(() => [{ projectHome: null }]).resolve(home)).toBeNull();
    expect(await fileHomes(() => [{ projectHome: pointer }]).resolve("project:other")).toBeNull();
  } finally {
    vi.unstubAllEnvs();
    await removeTestRoot(root);
  }
});

test("a file's Work binds only on its own route's door", async () => {
  const workspace = new RouteWorkspace({
    registrations: [],
    store: {
      ...memoryLanding(),
      moveState: async () => false,
      getState: async () => null,
      setState: async () => {},
    },
  });
  const routes = createPeRoutes({ workspace, timelineReceipts: async () => [], registrations: [] });
  const response = await withInvocationContext({ caller: human }, () =>
    routes.fetch(new Request("http://host/pe/route-state/pods?file=user/Settings/fans.json")),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { message: "Expected a pods file address <home>/<path>" },
  });
});
