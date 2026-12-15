/**
 * SCT-64: a key-only project-settings lookup depends on every session's document list.
 * Real host core (real `:memory:` SQLite, real fleet intake, real disk homes). The only seam is a
 * gate on the real content store: it holds A's project settings read open, so B can be discovered
 * with its first snapshot withheld while `ducts.design-layers` is mid-read.
 */
import { useHomesConfig } from "@pe/host-contracts/node/product-paths";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentKeySchema, feedDep } from "@pe/host-contracts/agent";
import {
  ContentStore,
  HomeRead,
  hostCoreLayer,
  ReadDoor,
  RequestIdentity,
  RevitFleet,
} from "@pe/host-core";
import { FeedDeps } from "@pe/host-core";
import { makeFeedDepsCollector } from "@pe/host-core/reads";
import { designLayers } from "@pe/ducts-host";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { settle } from "./effect-test.ts";

const KEY = documentKeySchema.parse("sct64-model");
const log = (stage: string, value: unknown) =>
  console.log("sct64.control", JSON.stringify({ stage, ...(value as object) }));

async function boot(onTestFinished: (fn: () => void | Promise<void>) => void) {
  const base = mkdtempSync(join(tmpdir(), "pe-sct64-"));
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

  const project = (pointer: string) => {
    const parent = join(base, pointer);
    mkdirSync(join(parent, "Pe.Tools", "Settings"), { recursive: true });
    writeFileSync(
      join(parent, "Pe.Tools", "Settings", "ducts.json"),
      JSON.stringify({ source: pointer }),
    );
    return { pointer };
  };
  const homes = { a: project("dirA/proj"), b: project("dirB/proj") };

  /** Armed, the next project-tier settings read (only A's home exists then) waits for release. */
  let gate: { reached: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | undefined;
  const mem = createInMemoryTestLayer();
  const core = hostCoreLayer({ reads: [designLayers] }).pipe(
    Layer.updateService(ContentStore, (store) =>
      ContentStore.of({
        ...store,
        read: (at) => {
          const held = gate;
          if (!held || at.tier !== "project" || at.relPath !== "Settings/ducts.json")
            return store.read(at);
          gate = undefined;
          return Deferred.succeed(held.reached, undefined).pipe(
            Effect.andThen(Deferred.await(held.release)),
            Effect.andThen(store.read(at)),
          );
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

  const pointerOf = { "revit-a": homes.a.pointer, "revit-b": homes.b.pointer } as const;
  const fence = (session: string) => ({ incarnationId: session, openId: session, keyEpoch: 1 });
  const snapshot = (session: "revit-a" | "revit-b", holds: boolean, seq: number) =>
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
  const docsOn = async (session: string) =>
    (await roster()).documents.filter((d) => d.sessionId === session && d.act.key === KEY).length;
  /** Push until the fleet's subscription has taken the frame (the stream subscribes lazily). */
  const settleSnapshot = (
    session: "revit-a" | "revit-b",
    holds: boolean,
    landed: () => Promise<boolean>,
  ) =>
    expect
      .poll(async () => {
        if (await landed()) return true;
        await snapshot(session, holds, 1);
        return landed();
      })
      .toBe(true);

  const door = Context.get(ctx, ReadDoor);
  const identity = { requestId: "sct64", caller: { kind: "human", via: "local" }, readOnly: true };
  /** The real `ducts.design-layers` read through the read door: answer, or refusal problem. */
  const read = (stage: string) =>
    settle(
      Effect.exit(
        door
          .value({ read: "ducts.design-layers", args: KEY })
          .pipe(Effect.provideService(RequestIdentity, identity as never)),
      ),
    ).then(async (exit) => {
      const outcome = Exit.isSuccess(exit)
        ? {
            project:
              (
                exit.value as { value: { settings: Array<{ tier: string; json?: unknown }> } }
              ).value.settings.find((t) => t.tier === "project")?.json ?? null,
            deps: [...exit.value.deps].sort(),
          }
        : {
            refused:
              JSON.stringify(exit.cause).match(/"problem":"([^"]*)"/)?.[1] ??
              JSON.stringify(exit.cause),
          };
      log(stage, { complete: (await roster()).complete, ...outcome });
      return outcome;
    });
  /** `projectHome` itself, with the dependencies it records. */
  const lookup = (stage: string, document: Parameters<HomeRead["Service"]["projectHome"]>[0]) =>
    settle(
      Effect.gen(function* () {
        const deps = yield* makeFeedDepsCollector();
        const exit = yield* Effect.exit(
          Effect.flatMap(HomeRead, (h) => h.projectHome(document)).pipe(
            Effect.provideService(FeedDeps, deps.service),
          ),
        );
        return { exit, deps: yield* deps.snapshot };
      }).pipe(Effect.provide(ctx)),
    ).then(({ exit, deps }) => {
      const outcome = Exit.isSuccess(exit)
        ? { home: exit.value._tag === "Some" ? exit.value.value.homeId : null, deps }
        : { refused: JSON.stringify(exit.cause).match(/"problem":"([^"]*)"/)?.[1], deps };
      log(stage, outcome);
      return outcome;
    });

  return {
    homes,
    fence,
    read,
    lookup,
    arm: () => {
      gate = { reached: Deferred.makeUnsafe<void>(), release: Deferred.makeUnsafe<void>() };
      return gate;
    },
    soleA: async () => {
      await discover("revit-a", 101);
      await settleSnapshot("revit-a", true, async () => (await docsOn("revit-a")) === 1);
    },
    discoverB: async () => {
      await discover("revit-b", 102);
      expect((await roster()).complete).toBe(false);
    },
    releaseB: (holds: boolean) =>
      settleSnapshot("revit-b", holds, async () => {
        const r = await roster();
        return r.complete && (await docsOn("revit-b")) === (holds ? 1 : 0);
      }),
  };
}

test("SCT-64 a key-only settings read that spans B's discovery answers like a fresh evaluation", async ({
  onTestFinished,
}) => {
  const h = await boot(onTestFinished);
  await h.soleA();
  const sole = await h.read("sole");
  expect(sole).toMatchObject({ project: { source: "dirA/proj" } });
  const aHome = (await h.lookup("sole-key-only", KEY)).home;
  expect(aHome).toEqual(expect.any(String));

  // Mid-read: A's settings file is being read when B is discovered with its snapshot withheld.
  const held = h.arm();
  const inFlight = h.read("mid-read-transition");
  await settle(Deferred.await(held.reached));
  await h.discoverB();
  await settle(Deferred.succeed(held.release, undefined));
  const transition = await inFlight;
  const fresh = await h.read("fresh-after-transition");
  expect(fresh).toEqual({ refused: "document-inventory-incomplete" });
  expect(transition).toEqual(fresh);
  // The key-only lookup holds the document list it chose from.
  expect(sole.deps).toContain(feedDep.inventory);

  // Exact A stays open while B is unknown, and records no inventory dependency.
  const exact = await h.lookup("exact-a", {
    key: KEY,
    session: "revit-a",
    fence: h.fence("revit-a"),
  });
  expect(exact).toEqual({ home: aHome, deps: [feedDep.document(KEY)] });
  const keyOnly = await h.lookup("key-only-withheld", KEY);
  expect(keyOnly.refused).toBe("document-inventory-incomplete");
  expect(keyOnly.deps).toContain(feedDep.inventory);

  // B sends an empty snapshot: the key again names A's opening alone.
  await h.releaseB(false);
  expect(await h.read("after-empty-snapshot")).toMatchObject({ project: { source: "dirA/proj" } });

  // B now holds the same key: exact A still resolves; the key alone is ambiguous.
  await h.releaseB(true);
  expect(await h.read("after-duplicate-snapshot")).toEqual({ refused: "ambiguous" });
  expect(
    (
      await h.lookup("exact-a-duplicate", {
        key: KEY,
        session: "revit-a",
        fence: h.fence("revit-a"),
      })
    ).home,
  ).toBe(aHome);
});
