/**
 * SCT-66: a Ducts plan and apply naming A's opening by its fence alone (no session) while a second
 * Revit session's inventory is unknown. The common bind picks A from the fence; the settings lookup
 * must read the bound opening, not the caller's bare selector.
 * Real host core (real `:memory:` SQLite, real fleet intake, real disk homes), with Revit replaced
 * only at the bridge wire: every `POST /op/run` is recorded per session, so a dispatch is visible.
 * Session A is warm; B is discovered and its first snapshot is withheld (`roster.complete` false).
 */
import { useHomesConfig } from "@pe/host-contracts/node/product-paths";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindWork, documentKeySchema } from "@pe/host-contracts/agent";
import {
  ActionJournal,
  hostCoreLayer,
  RevitFleet,
  RevitTransport,
  sha256Hex,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { designLayers } from "@pe/ducts-host";
import { ductsRulings } from "@pe/ducts-host/action-runtime";
import { HomeFiles } from "@pe/host-internal/home-files";
import { snapshot as ductSliceSnapshot } from "../../../products/ducts/domain/src/test-fixture.ts";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { settle } from "./effect-test.ts";

const ductSnapshot = () => ({
  ...structuredClone(ductSliceSnapshot),
  nodes: ductSliceSnapshot.nodes.map((node) =>
    node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
  ),
});
const KEY = documentKeySchema.parse("key-only-model");
const FAMILIES = "revit.catalog.loaded-families";
const log = (stage: string, value: unknown) =>
  console.log("sct66.control", JSON.stringify({ stage, ...(value as object) }));

async function boot(onTestFinished: (fn: () => void | Promise<void>) => void) {
  const base = mkdtempSync(join(tmpdir(), "pe-sct66-"));
  for (const [name, path] of [
    ["PE_TOOLS_PRODUCT_HOME", join(base, "user")],
    ["PE_TOOLS_SHARED_ROOT", join(base, "Software", "Pe.Tools")],
  ] as const) {
    mkdirSync(path, { recursive: true });
    const old = process.env[name];
    process.env[name] = path;
    onTestFinished(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
  const previous = useHomesConfig(undefined);
  onTestFinished(() => void useHomesConfig(previous));
  const config = resolveDesktopHostConfig();

  // Revit at the wire: record every dispatch; answer the family catalog with one loaded family.
  const dispatched: Array<{ session: string; key: string; body: Record<string, unknown> }> = [];
  /** Per-key wire answers a test installs (the Ducts plan/apply ops); everything else passes through. */
  const answers = new Map<string, unknown>();
  const catalog = {
    summary: { truncated: false },
    families: [
      {
        familyName: "Supply Diffuser",
        categoryName: "Air Terminals",
        placementType: "OneLevelBased",
        types: [{ typeName: "24x24" }],
      },
    ],
  };
  const mem = createInMemoryTestLayer();
  const core = hostCoreLayer({ reads: [designLayers] }).pipe(
    Layer.updateService(RevitTransport, (wire) =>
      RevitTransport.of({
        ...wire,
        exchange: (sessionId, request) => {
          if (request.method !== "POST" || request.path !== "/op/run")
            return wire.exchange(sessionId, request);
          const body = JSON.parse(request.body ?? "{}") as { requestId: string; key: string };
          dispatched.push({ session: sessionId, key: body.key, body });
          const result = body.key === FAMILIES ? catalog : answers.get(body.key);
          if (result === undefined) return wire.exchange(sessionId, request);
          const reply = { requestId: body.requestId, key: body.key, verdict: "ok", result };
          return Effect.succeed({
            status: 200,
            body: new TextEncoder().encode(JSON.stringify(reply)),
          });
        },
      }),
    ),
    Layer.provideMerge(Layer.merge(mem.layer, desktopContentStoreLayer({ config }))),
  );
  const scope = Scope.makeUnsafe();
  onTestFinished(async () => {
    await settle(Scope.close(scope, Exit.void));
  });
  const ctx = await settle(Layer.buildWithScope(core, scope));
  const fleet = Context.get(ctx, RevitFleet);
  const roster = () => settle(fleet.roster);

  const project = (pointer: string) => {
    const parent = join(base, pointer);
    mkdirSync(join(parent, "Pe.Tools", "Settings"), { recursive: true });
    const root = join(parent, "Pe.Tools");
    const settings = join(root, "Settings", "ducts.json");
    return {
      pointer,
      root,
      settings,
      id: sha256Hex("settings-home\0" + join(realpathSync.native(parent), "Pe.Tools")),
      toolbar: join(root, "Settings", "toolbar.json"),
    };
  };
  const homes = { a: project("dirA/proj"), b: project("dirB/proj") };
  writeFileSync(homes.a.settings, JSON.stringify({ source: "A" }));
  writeFileSync(homes.b.settings, JSON.stringify({ source: "B" }));

  const pointerOf = { "revit-a": homes.a.pointer, "revit-b": homes.b.pointer } as const;
  const fence = (session: string) => ({ incarnationId: session, openId: session, keyEpoch: 1 });
  const snapshot = (session: "revit-a" | "revit-b", holds: boolean, seq = 1) =>
    settle(
      mem.controls.revit.pushEvent(
        session,
        JSON.stringify({
          event: "snapshot",
          incarnationId: session,
          seq,
          documents: holds
            ? [
                {
                  openId: session,
                  key: KEY,
                  fence: fence(session),
                  title: "Model",
                  isActive: true,
                  isFamilyDocument: false,
                  changeRevision: seq,
                  projectHome: pointerOf[session],
                },
              ]
            : [],
        }),
      ),
    );
  const discover = async (session: "revit-a" | "revit-b", pid: number) => {
    await settle(
      mem.controls.revit.addSession({
        sessionId: session,
        process: { id: pid, startUtcUnixMs: 1700000000000, instanceId: session },
        year: 2026,
        sdkSessionId: session,
        buildStamp: "test",
        selector: { lane: "test", serviceName: session, sourceRoot: null, installedRoot: null },
      }),
    );
    await expect
      .poll(async () => (await roster()).sessions.some((s) => s.sessionId === session))
      .toBe(true);
  };
  /** Push until the fleet's subscription has taken the frame (the stream subscribes lazily). */
  const settleSnapshot = async (
    session: "revit-a" | "revit-b",
    holds: boolean,
    seq: number,
    landed: () => Promise<boolean>,
  ) => {
    await expect
      .poll(async () => {
        if (await landed()) return true;
        await snapshot(session, holds, seq);
        return landed();
      })
      .toBe(true);
  };
  const docsOn = async (session: string) =>
    (await roster()).documents.filter((d) => d.sessionId === session && d.act.key === KEY).length;

  return {
    ctx,
    fleet,
    roster,
    homes,
    dispatched,
    answers,
    base,
    families: () => dispatched.filter((d) => d.key === FAMILIES).map((d) => d.session),
    fence,
    soleA: async () => {
      await discover("revit-a", 101);
      await settleSnapshot("revit-a", true, 1, async () => (await docsOn("revit-a")) === 1);
    },
    /** B is discovered; its first snapshot is withheld, so the roster stays incomplete. */
    discoverB: async () => {
      await discover("revit-b", 102);
      const r = await roster();
      expect(r.sessions.length).toBe(2);
      expect(r.complete).toBe(false);
    },
    releaseB: async (holds: boolean) => {
      await settleSnapshot("revit-b", holds, 1, async () => {
        const r = await roster();
        return r.complete && (await docsOn("revit-b")) === (holds ? 1 : 0);
      });
    },
  };
}

const tree = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" })
        .map(
          (p) =>
            `${p}:${statSync(join(dir, p)).isFile() ? sha256Hex(readFileSync(join(dir, p), "utf8")) : "dir"}`,
        )
        .sort()
    : [];

test("SCT-66 a Ducts plan and apply naming A by fence alone read A's settings while B is unknown", async ({
  onTestFinished,
}) => {
  const h = await boot(onTestFinished);
  // Each home names a different parameter slot; the slot rides on the roster read's wire request.
  writeFileSync(
    h.homes.a.settings,
    JSON.stringify({ source: "A", parameters: { requiredEsp: "A_ESP" } }),
  );
  writeFileSync(
    h.homes.b.settings,
    JSON.stringify({ source: "B", parameters: { requiredEsp: "B_ESP" } }),
  );
  const homeTrees = () => [tree(h.homes.a.root), tree(h.homes.b.root)];
  const before = homeTrees();
  h.answers.set("ducts.snapshot.roster", ductSnapshot());
  h.answers.set("ducts.apply.plan", {
    previewOnly: true,
    writes: [{ kind: "store", id: 0, outcome: "planned" }],
    counts: { planned: 1, written: 0, refused: 0, unchanged: 0 },
    storeRevision: 1,
  });
  h.answers.set("ducts.apply", {
    previewOnly: false,
    writes: [{ kind: "store", id: 0, outcome: "written" }],
    counts: { planned: 0, written: 1, refused: 0, unchanged: 0 },
    storeRevision: 2,
  });

  const by = await settle(
    writer({ caller: { kind: "human", via: "local" }, requestId: "sct66", readOnly: false }).pipe(
      Effect.provide(h.ctx),
    ),
  );
  const workspace = new RouteWorkspace({
    registrations: createRouteRegistrations((effect) => settle(effect.pipe(Effect.provide(h.ctx)))),
    workRead: Context.get(h.ctx, WorkRead),
    workWrite: Context.get(h.ctx, WorkWrite),
    workRoutes: Context.get(h.ctx, WorkRoutes),
    run: (eff) => settle(eff.pipe(Effect.provide(FeedDepsNoopLayer))),
  });
  await workspace.ready;
  const ducts = bindWork("duct-systems", KEY);
  expect((await workspace.start(bindWork("fans", KEY), {}, by)).ok).toBe(true);
  expect((await workspace.start(ducts, {}, by)).ok).toBe(true);
  const staged = await workspace.write(ducts, "duct-systems", by, {
    kind: "apply",
    expectedRevision: (await workspace.view(ducts, "duct-systems"))!.revision,
    press: "press-sct66",
    label: "Stage one rule table so the plan has a write",
    patches: [
      { path: ["rules", "elbow-round-smooth", "edit"], value: { value: { table: "CD3-21" } } },
    ],
  });
  expect(staged.ok).toBe(true);

  const journal = Context.get(h.ctx, ActionJournal);
  const files = Context.get(
    await settle(Layer.build(HomeFiles.layer()).pipe(Scope.provide(Scope.makeUnsafe()))),
    HomeFiles,
  );
  const deps = { files, captures: { kept: {} as never } };
  /** A's opening by fence alone: no session names it. */
  const fenceOnly = (fence = h.fence("revit-a")) => ({
    kind: "document" as const,
    key: KEY,
    fence,
  });
  /** The real Ducts command body through the real journal: bind, prepare (settings), then native. */
  const act = async (stage: string, key: "sheet.plan" | "sheet.apply", target: object) => {
    const from = h.dispatched.length;
    const cmd = ductsRulings(key, key === "sheet.plan" ? "plan" : "apply")(deps);
    const revision = (await workspace.view(ducts, "duct-systems"))!.revision;
    const exit = await settle(
      Effect.exit(
        journal
          .execute(cmd, { work: { key: ducts, revision } }, by, {
            target: target as never,
            wait: true,
          })
          .pipe(Effect.provide(h.ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
    );
    const sent = h.dispatched.slice(from).map(({ session, key, body }) => ({
      session,
      key,
      target: body.target,
      requiredEsp: JSON.stringify(body).match(/"requiredEsp":"([^"]*)"/)?.[1],
    }));
    const outcome = Exit.isSuccess(exit)
      ? {
          state: exit.value.state,
          problem: (exit.value as { problem?: unknown }).problem,
          error: (exit.value as { error?: unknown }).error,
        }
      : {
          refused:
            JSON.stringify(exit.cause).match(/"problem":"([^"]*)"/)?.[1] ??
            JSON.stringify(exit.cause),
          message: JSON.stringify(exit.cause).match(/"message":"([^"]*)"/)?.[1],
        };
    log(stage, { complete: (await h.roster()).complete, ...outcome, sent });
    return { ...outcome, sent };
  };
  const onlyA = (sent: Array<{ session: string; target: unknown; requiredEsp?: string }>) => {
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) {
      expect(s.session).toBe("revit-a");
      expect(s.target).toEqual({ key: KEY, fence: h.fence("revit-a") });
    }
  };

  await h.soleA();
  await h.discoverB();

  const plan = await act("fence-only-plan", "sheet.plan", fenceOnly());
  expect(plan.state, JSON.stringify(plan)).toBe("succeeded");
  onlyA(plan.sent);
  expect(plan.sent.map((s) => s.key)).toContain("ducts.apply.plan");
  expect(plan.sent.find((s) => s.key === "ducts.snapshot.roster")?.requiredEsp).toBe("A_ESP");
  const apply = await act("fence-only-apply", "sheet.apply", fenceOnly());
  expect(apply.state, JSON.stringify(apply)).toBe("succeeded");
  onlyA(apply.sent);
  expect(apply.sent.map((s) => s.key)).toContain("ducts.apply");
  expect(apply.sent.find((s) => s.key === "ducts.snapshot.roster")?.requiredEsp).toBe("A_ESP");

  // Fail closed: a bare key while B is unknown, and a fence that no longer names A's opening.
  const keyOnly = await act("key-only-plan", "sheet.plan", { kind: "document", key: KEY });
  expect(keyOnly.refused, JSON.stringify(keyOnly)).toBe("document-inventory-incomplete");
  expect(keyOnly.sent).toEqual([]);
  const stale = await act(
    "stale-fence-plan",
    "sheet.plan",
    fenceOnly({ ...h.fence("revit-a"), openId: "reopened" }),
  );
  // While B is unknown a fence no session reports could be B's, so the bind waits rather than
  // calling it closed; either way nothing dispatches.
  expect(stale.refused, JSON.stringify(stale)).toBe("document-inventory-incomplete");
  expect(stale.sent).toEqual([]);

  // Nothing landed in B or either home: B got no dispatch and both home trees are byte-identical.
  expect(h.dispatched.filter((d) => d.session === "revit-b")).toEqual([]);
  const after = homeTrees();
  log("homes-on-disk", { before, after });
  expect(after).toEqual(before);
});
