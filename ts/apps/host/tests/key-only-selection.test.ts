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
  hostCoreLayer,
  ReadDoor,
  RequestIdentity,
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
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { settingsGatewayLocal } from "../src/tiered-settings.ts";
import { targetHomes } from "@pe/host-internal/target-homes";
import { pictureCaptures, settle } from "./effect-test.ts";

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
  const dispatched: Array<{ session: string; key: string }> = [];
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
          dispatched.push({ session: sessionId, key: body.key });
          if (body.key !== FAMILIES) return wire.exchange(sessionId, request);
          const reply = {
            requestId: body.requestId,
            key: body.key,
            verdict: "ok",
            result: catalog,
          };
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
