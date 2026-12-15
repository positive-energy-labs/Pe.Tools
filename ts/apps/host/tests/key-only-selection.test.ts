/**
 * SCT-46 / SCT-47: key-only document selection while a second Revit session's inventory is unknown.
 * Real host core (real `:memory:` SQLite, real fleet intake, real disk homes), with Revit replaced
 * only at the bridge wire: every `POST /op/run` is recorded per session, so a dispatch is visible.
 * Session A is warm; B is discovered and its first snapshot is withheld (`roster.complete` false).
 */
import { useHomesConfig } from "@pe/host-contracts/node/product-paths";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindWork, documentKeySchema, familyCatalogRequest } from "@pe/host-contracts/agent";
import {
  ActionJournal,
  HomeRead,
  hostCoreLayer,
  ReadDoor,
  RequestIdentity,
  RunRegistry,
  RevitFleet,
  RevitRead,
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
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { actCapability, type CapabilityActPorts } from "../src/capability-act.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { settingsGatewayLocal } from "../src/tiered-settings.ts";
import { targetHomes } from "@pe/host-internal/target-homes";
import { pictureCaptures, settle } from "./effect-test.ts";

const ductSnapshot = () => ({
  ...structuredClone(ductSliceSnapshot),
  nodes: ductSliceSnapshot.nodes.map((node) =>
    node.kind === "equipment" ? { ...node, family: "Fan Coil Unit", type: "FC-1" } : node,
  ),
});
const KEY = documentKeySchema.parse("key-only-model");
const FAMILIES = "revit.catalog.loaded-families";
const log = (stage: string, value: unknown) =>
  console.log("key-select.control", JSON.stringify({ stage, ...(value as object) }));

async function boot(onTestFinished: (fn: () => void | Promise<void>) => void) {
  const base = mkdtempSync(join(tmpdir(), "pe-key-select-"));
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

test("SCT-46 Families Work admission selects by key only after every session's inventory is known", async ({
  onTestFinished,
}) => {
  const h = await boot(onTestFinished);
  const by = await settle(
    writer({ caller: { kind: "human", via: "local" }, requestId: "sct46", readOnly: false }).pipe(
      Effect.provide(h.ctx),
    ),
  );
  // The production registrations: Families Work carries `familiesAdmission` (app.ts wires the same).
  const workspace = new RouteWorkspace({
    registrations: createRouteRegistrations((effect) => settle(effect.pipe(Effect.provide(h.ctx)))),
    workRead: Context.get(h.ctx, WorkRead),
    workWrite: Context.get(h.ctx, WorkWrite),
    workRoutes: Context.get(h.ctx, WorkRoutes),
    run: (eff) => settle(eff.pipe(Effect.provide(FeedDepsNoopLayer))),
  });
  await workspace.ready;
  const key = bindWork("families", KEY);
  let n = 0;
  /** Each write changes the scope (a new category list), so admission must read the catalog. */
  const write = async (stage: string) => {
    const before = h.families().length;
    const revision = (await workspace.view(key, "families"))?.revision ?? 0;
    const categories = ["Air Terminals", ...Array.from({ length: ++n }, (_, i) => `Extra ${i}`)];
    const result = (await workspace.publish(
      key,
      "families",
      by,
      [
        {
          path: ["scope", "edit"],
          value: {
            value: {
              categoryNames: categories,
              placementScope: "AllLoaded",
              familyNames: ["Supply Diffuser"],
            },
          },
        },
      ],
      revision,
    )) as { ok: boolean; code?: string; agentHint?: string };
    const sent = h.families().slice(before);
    log(stage, { complete: (await h.roster()).complete, result, dispatches: sent });
    return { result, sent };
  };

  await h.soleA();
  const sole = await write("sole");
  expect(sole.result.ok, JSON.stringify(sole.result)).toBe(true);
  expect(sole.sent).toEqual(["revit-a"]);

  await h.discoverB();
  const withheld = await write("withheld");
  expect(withheld.result).toMatchObject({ ok: false, code: "document-unavailable" });
  expect(withheld.result.agentHint).toMatch(/revit-a, revit-b are incomplete/);
  expect(withheld.sent).toEqual([]);

  // Explicit session use stays open while B is unknown: the exact read admission sends once A is named.
  await settle(
    Effect.flatMap(RevitRead, (revit) =>
      revit.native(FAMILIES, {
        via: null,
        request: familyCatalogRequest({
          categoryNames: ["Air Terminals"],
          placementScope: "AllLoaded",
          familyNames: [],
        }),
        target: { kind: "document", key: KEY, session: "revit-a", fence: h.fence("revit-a") },
      }),
    ).pipe(
      Effect.provide(FeedDepsNoopLayer),
      Effect.provideService(RequestIdentity, {
        requestId: "sct46-explicit",
        caller: { kind: "human", via: "local" },
        readOnly: true,
      }),
      Effect.provide(h.ctx),
    ),
  );
  expect(h.families().at(-1)).toBe("revit-a");
  log("explicit-a", { dispatches: h.families().slice(-1) });

  await h.releaseB(false);
  const recovered = await write("after-empty-snapshot");
  expect(recovered.result.ok, JSON.stringify(recovered.result)).toBe(true);
  expect(recovered.sent).toEqual(["revit-a"]);

  await h.releaseB(true);
  const duplicate = await write("after-duplicate-snapshot");
  expect(duplicate.result).toMatchObject({ ok: false, code: "document-unavailable" });
  expect(duplicate.result.agentHint).toMatch(/key-only-model is open in 2 Revit sessions/);
  expect(duplicate.sent).toEqual([]);
});

test("SCT-47 project home by key waits for every session's inventory and never writes a home by key alone", async ({
  onTestFinished,
}) => {
  const h = await boot(onTestFinished);
  const door = Context.get(h.ctx, ReadDoor);
  const identity = { requestId: "sct47", caller: { kind: "human", via: "local" }, readOnly: true };
  /** `ducts.design-layers` is a real key-only caller of `HomeRead.tiers` -> `projectHome`. */
  const read = async (stage: string) => {
    const exit = await settle(
      Effect.exit(
        door
          .value({ read: "ducts.design-layers", args: KEY })
          .pipe(Effect.provideService(RequestIdentity, identity as never)),
      ),
    );
    const outcome = Exit.isSuccess(exit)
      ? {
          project: (
            exit.value as { value: { settings: Array<{ tier: string; json?: unknown }> } }
          ).value.settings.find((t) => t.tier === "project")?.json,
        }
      : { refused: JSON.stringify(exit.cause) };
    log(stage, { complete: (await h.roster()).complete, ...outcome });
    return outcome;
  };

  const journal = Context.get(h.ctx, ActionJournal);
  const by = await settle(
    writer({ caller: { kind: "human", via: "local" }, requestId: "sct47w", readOnly: false }).pipe(
      Effect.provide(h.ctx),
    ),
  );
  const local = settingsGatewayLocal(
    async (scope) => (await settle(targetHomes(h.fleet, scope))).pointer ?? undefined,
    h.ctx,
  );
  const toolbar = gatewayExecutor(
    "settings.tiers.write",
    h.fleet,
    (_key, input, scope, details) =>
      Effect.tryPromise(() =>
        local["settings.tiers.write"](input, scope, {
          identity: by,
          expectedPath: details?.settingPath,
        }),
      ),
    pictureCaptures(mkdtempSync(join(tmpdir(), "pe-key-select-pics-"))),
  );
  const bytes = () =>
    [h.homes.a.toolbar, h.homes.b.toolbar].map((p) =>
      existsSync(p) ? readFileSync(p, "utf8") : null,
    );
  /** The project settings write door, against a key-only or an exact (session + fence) target. */
  const save = async (stage: string, target: object, value: string) => {
    const exit = await settle(
      Effect.exit(
        journal
          .execute(
            toolbar,
            {
              owner: "toolbar",
              tier: "project",
              path: ["ribbon"],
              value,
              expectedSha256: null,
              expectedHomeId: h.homes.a.id,
            },
            by,
            { target: target as never },
          )
          .pipe(Effect.provide(h.ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
    );
    const state = Exit.isSuccess(exit)
      ? exit.value.state
      : `refused: ${JSON.stringify(exit.cause).match(/"message":"([^"]*)"/)?.[1]}`;
    const onDisk = bytes();
    log(stage, { state, a: onDisk[0], b: onDisk[1] });
    return { state, onDisk };
  };

  await h.soleA();
  expect(await read("sole")).toEqual({ project: { source: "A" } });

  await h.discoverB();
  const withheld = await read("withheld");
  expect(withheld).toEqual({
    refused: expect.stringMatching(
      /document-inventory-incomplete.*revit-a, revit-b are incomplete/,
    ),
  });

  // No home is written by key alone, and the exact opening on A writes only A's bytes.
  const keyOnly = await save("write-key-only", { kind: "document", key: KEY }, "page:@pages/k");
  expect(keyOnly.state).not.toBe("succeeded");
  expect(keyOnly.onDisk).toEqual([null, null]);
  const exact = await save(
    "write-explicit-a",
    { kind: "document", key: KEY, fence: h.fence("revit-a"), session: "revit-a" },
    "page:@pages/a",
  );
  expect(exact.state).toBe("succeeded");
  expect(JSON.parse(exact.onDisk[0]!)).toMatchObject({ ribbon: "page:@pages/a" });
  expect(exact.onDisk[1]).toBeNull();

  await h.releaseB(false);
  expect(await read("after-empty-snapshot")).toEqual({ project: { source: "A" } });

  await h.releaseB(true);
  const duplicate = await read("after-duplicate-snapshot");
  expect(duplicate).toEqual({ refused: expect.stringMatching(/ambiguous/) });
});

test("SCT-49 a Ducts plan and apply naming A's exact opening read A's settings while B is unknown", async ({
  onTestFinished,
}) => {
  const h = await boot(onTestFinished);
  // Each home names a different parameter slot. The slot rides on the roster read's wire request,
  // so the dispatch itself shows whose settings the action read.
  const settingsOf = { a: h.homes.a.settings, b: h.homes.b.settings };
  writeFileSync(
    settingsOf.a,
    JSON.stringify({ source: "A", parameters: { requiredEsp: "A_ESP" } }),
  );
  writeFileSync(
    settingsOf.b,
    JSON.stringify({ source: "B", parameters: { requiredEsp: "B_ESP" } }),
  );
  const settingsBytes = () => [settingsOf.a, settingsOf.b].map((p) => readFileSync(p, "utf8"));
  const before = settingsBytes();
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
    writer({ caller: { kind: "human", via: "local" }, requestId: "sct49", readOnly: false }).pipe(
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
    press: "press-sct49",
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
  const exact = (session: string, fence = h.fence(session)) => ({
    kind: "document" as const,
    key: KEY,
    fence,
    session,
  });
  /** The real Ducts command body through the real journal: bind, prepare (settings), then native. */
  const act = async (stage: string, key: "sheet.plan" | "sheet.apply", target: object) => {
    const from = h.dispatched.length;
    const cmd = ductsRulings(key, key === "sheet.plan" ? "plan" : "apply")(deps);
    // Apply retires the staged cell, so each act binds the Work revision it reads now.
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
      ? { state: exit.value.state, problem: (exit.value as { problem?: unknown }).problem }
      : {
          refused:
            JSON.stringify(exit.cause).match(/"problem":"([^"]*)"/)?.[1] ??
            JSON.stringify(exit.cause),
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
  const sole = await act("ducts-sole-plan", "sheet.plan", exact("revit-a"));
  expect(sole.state).toBe("succeeded");
  onlyA(sole.sent);
  expect(sole.sent.find((s) => s.key === "ducts.snapshot.roster")?.requiredEsp).toBe("A_ESP");

  await h.discoverB();
  // The witnessed refusal: the plan names A's exact opening, yet its settings lookup went by key.
  const plan = await act("ducts-withheld-exact-plan", "sheet.plan", exact("revit-a"));
  expect(plan.state, JSON.stringify(plan)).toBe("succeeded");
  onlyA(plan.sent);
  expect(plan.sent.find((s) => s.key === "ducts.snapshot.roster")?.requiredEsp).toBe("A_ESP");
  expect(plan.sent.map((s) => s.key)).toContain("ducts.apply.plan");
  const apply = await act("ducts-withheld-exact-apply", "sheet.apply", exact("revit-a"));
  expect(apply.state, JSON.stringify(apply)).toBe("succeeded");
  onlyA(apply.sent);
  expect(apply.sent.map((s) => s.key)).toContain("ducts.apply");
  expect(apply.sent.find((s) => s.key === "ducts.snapshot.roster")?.requiredEsp).toBe("A_ESP");

  // Fail closed: key only while B is unknown, and a fence that no longer names A's opening.
  const keyOnly = await act("ducts-withheld-key-only", "sheet.plan", {
    kind: "document",
    key: KEY,
  });
  expect(keyOnly.refused, JSON.stringify(keyOnly)).toBe("document-inventory-incomplete");
  expect(keyOnly.sent).toEqual([]);
  // The same key-only plan through capabilities.act, the door Pea and Pages use. That door turns a
  // key into an exact opening before the journal sees it, so it must refuse here itself. The only
  // glue is the registry's lookup of `sheet.plan`; the journal and the Ducts body are the real ones.
  const ports = {
    run: <A, E>(work: Effect.Effect<A, E>) =>
      settle(work.pipe(Effect.provide(FeedDepsNoopLayer), Effect.provide(h.ctx))) as Promise<A>,
    fleet: h.fleet,
    journal,
    runs: Context.get(h.ctx, RunRegistry),
    workspace,
    owners: {
      executeCommand: (
        admission: { key: string; id: string; target: object; input: unknown },
        identity: { requestId: string },
      ) =>
        journal.execute(ductsRulings("sheet.plan", "plan")(deps), admission.input as never, by, {
          id: admission.id,
          target: admission.target as never,
        }),
    },
  } as unknown as CapabilityActPorts;
  const viaAct = async (stage: string) => {
    const from = h.dispatched.length;
    const outcome = await actCapability(
      {
        key: "op:sheet.plan",
        target: { kind: "document", key: KEY },
        input: {
          work: { key: ducts, revision: (await workspace.view(ducts, "duct-systems"))!.revision },
        },
      },
      { requestId: `sct49-${stage}`, caller: { kind: "human", via: "local" }, readOnly: false },
      ports,
    );
    const sent = h.dispatched.slice(from).map(({ session, key }) => ({ session, key }));
    log(stage, { complete: (await h.roster()).complete, outcome, sent });
    return { outcome, sent };
  };
  const actKeyOnly = await viaAct("act-withheld-key-only");
  expect(actKeyOnly.outcome).toMatchObject({
    kind: "refused",
    code: "document-inventory-incomplete",
  });
  expect(actKeyOnly.sent).toEqual([]);
  const stale = await act(
    "ducts-withheld-stale-fence",
    "sheet.plan",
    exact("revit-a", { incarnationId: "revit-a", openId: "reopened", keyEpoch: 1 }),
  );
  expect(stale.refused).toBe("target.document-closed");
  expect(stale.sent).toEqual([]);
  // The settings lookup itself, for an opening that changes between bind and prepare.
  const tiers = async (stage: string, document: Parameters<HomeRead["Service"]["tiers"]>[1]) => {
    const exit = await settle(
      Effect.exit(
        Effect.flatMap(HomeRead, (homes) => homes.tiers("ducts", document)).pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.provide(h.ctx),
        ),
      ),
    );
    const outcome = Exit.isSuccess(exit)
      ? { project: exit.value.find((t) => t.home.tier === "project")?.value ?? null }
      : {
          refused: JSON.stringify(exit.cause)
            .match(/"problem":"([^"]*)","message":"([^"]*)"/)
            ?.slice(1),
        };
    log(stage, outcome);
    return outcome;
  };
  expect(await tiers("tiers-exact-a", exact("revit-a"))).toEqual({
    project: { source: "A", parameters: { requiredEsp: "A_ESP" } },
  });
  expect(
    (
      await tiers(
        "tiers-stale-fence",
        exact("revit-a", { ...h.fence("revit-a"), openId: "reopened" }),
      )
    ).refused?.[0],
  ).toBe("stale-fence");
  expect((await tiers("tiers-gone-session", exact("revit-c"))).refused?.[0]).toBe(
    "document-closed",
  );
  const keyOnlyTiers = await tiers("tiers-key-only", KEY);
  expect(keyOnlyTiers.refused?.[0]).toBe("document-inventory-incomplete");
  expect(keyOnlyTiers.refused?.[1]).toMatch(
    /revit-a, revit-b are incomplete.*Retry after they arrive\.$/,
  );
  expect(keyOnlyTiers.refused?.[1]).not.toMatch(/specify a session/);

  // B now holds the same key: the session still names A's opening; the key alone is ambiguous.
  await h.releaseB(true);
  const dup = await act("ducts-duplicate-exact-plan", "sheet.plan", exact("revit-a"));
  expect(dup.state).toBe("succeeded");
  onlyA(dup.sent);
  expect(dup.sent.find((s) => s.key === "ducts.snapshot.roster")?.requiredEsp).toBe("A_ESP");
  const dupKeyOnly = await act("ducts-duplicate-key-only", "sheet.plan", {
    kind: "document",
    key: KEY,
  });
  expect(dupKeyOnly.refused).toBe("target.ambiguous");
  expect(dupKeyOnly.sent).toEqual([]);

  // No home was written: both settings files hold their original bytes, and B received no dispatch.
  expect(settingsBytes()).toEqual(before);
  expect(h.dispatched.filter((d) => d.session === "revit-b")).toEqual([]);
});
