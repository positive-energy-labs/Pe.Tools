import { useHomesConfig } from "@pe/host-contracts/node/product-paths";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { documentKeySchema } from "@pe/host-contracts/agent";
import { SSE_EVENT_TYPES } from "@pe/host-contracts/pe-revit-contract";
import {
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import {
  ActionJournal,
  HomeRead,
  hostCoreLayer,
  RevitFleet,
  sha256Hex,
  WorkRead,
  WorkRoutes,
  WorkWrite,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { desktopHomeId } from "@pe/host-internal/home-files";
import { projectSettingsHomeId } from "@pe/host-internal/settings-files";
import { targetHomes } from "@pe/host-internal/target-homes";
import { commands } from "@pe/product-catalog/actions";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { RouteWorkspace } from "@pe/runtime";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { expect, test } from "vite-plus/test";
import { createInMemoryTestLayer } from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { fileHomes } from "../src/file-homes.ts";
import { gatewayExecutor } from "../src/gateway-actions.ts";
import { homeWriteLog, undoHome } from "../src/home-apply.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { podContextFor, writeMemberOnce } from "../src/pod-command-helpers.ts";
import { readRibbon } from "../src/ribbon-settings.ts";
import { readMember, throughPodUndoDoor } from "../src/settings.ts";
import { settingsFileExecutors } from "../src/settings-file-work.ts";
import { settingsGatewayLocal } from "../src/tiered-settings.ts";
import { pictureCaptures, settle } from "./effect-test.ts";

test("Nested project Work, ribbon and Pod writes follow the open model and undo only their own bytes", async ({
  onTestFinished,
}) => {
  const base = mkdtempSync(join(tmpdir(), "pe-nested-"));
  const firm = join(base, "Software", "Pe.Tools");
  const user = join(base, "user");
  for (const [name, path] of [
    ["PE_TOOLS_PRODUCT_HOME", user],
    ["PE_TOOLS_SHARED_ROOT", firm],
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
  onTestFinished(() => {
    useHomesConfig(previous);
  });
  const config = resolveDesktopHostConfig();
  const scope = Scope.makeUnsafe();
  onTestFinished(() => settle(Scope.close(scope, Exit.void)));
  const mem = createInMemoryTestLayer();
  const ports = Layer.merge(mem.layer, desktopContentStoreLayer({ config }));
  const ctx = await settle(
    Layer.buildWithScope(hostCoreLayer().pipe(Layer.provideMerge(ports)), scope),
  );
  const fleet = Context.get(ctx, RevitFleet);
  const reads = Context.get(ctx, HomeRead);
  const journal = Context.get(ctx, ActionJournal);
  const by = await settle(
    writer({ caller: { kind: "human", via: "local" }, requestId: "nested", readOnly: false }).pipe(
      Effect.provide(ctx),
    ),
  );
  const workspace = new RouteWorkspace({
    registrations: createRouteRegistrations((effect) => settle(effect.pipe(Effect.provide(ctx)))),
    workRead: Context.get(ctx, WorkRead),
    workWrite: Context.get(ctx, WorkWrite),
    workRoutes: Context.get(ctx, WorkRoutes),
    run: (eff) => settle(eff.pipe(Effect.provide(FeedDepsNoopLayer))),
  });
  await workspace.ready;
  const files = fileHomes(async () => (await settle(fleet.roster)).documents);
  const settings = settingsFileExecutors(fleet, { homesServices: ctx, workspace });
  const local = settingsGatewayLocal(
    async (scope) => (await settle(targetHomes(fleet, scope))).pointer ?? undefined,
    ctx,
  );
  const toolbar = gatewayExecutor(
    "settings.tiers.write",
    fleet,
    (_key, input, scope, details) =>
      Effect.tryPromise(() =>
        local["settings.tiers.write"](input, scope, {
          identity: by,
          expectedPath: details?.settingPath,
        }),
      ),
    pictureCaptures(base),
  );
  const project = (pointer: string) => {
    const parent = join(base, pointer);
    mkdirSync(parent, { recursive: true });
    const root = join(parent, "Pe.Tools");
    const id = sha256Hex("settings-home\0" + join(realpathSync.native(parent), "Pe.Tools"));
    const storage = desktopHomeId("project", root);
    const key = {
      binding: "file",
      route: "settings",
      file: { home: `project:${id}`, path: "Settings/ducts.json" },
    } as const;
    return {
      pointer,
      root,
      id,
      storage,
      key,
      path: join(root, key.file.path),
      ribbon: join(root, "Settings", "toolbar.json"),
    };
  };
  const a = project("dirA/proj"),
    b = project("dirB/proj"),
    decoy = project("proj");
  const member = { pod: "sample", path: "settings/spec.json" };
  const installPod = (home: typeof a) => {
    const pod = join(home.root, "Pods", member.pod);
    mkdirSync(join(pod, "settings"), { recursive: true });
    writeFileSync(
      join(pod, "pod.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: member.pod,
        name: "Sample",
        version: "0.1.0",
        entrypoints: [],
      }),
    );
    writeFileSync(join(pod, member.path), JSON.stringify({ source: home.pointer }));
  };
  installPod(decoy);
  mkdirSync(join(decoy.root, "Settings"));
  writeFileSync(decoy.path, "{}");
  writeFileSync(decoy.ribbon, "{}");
  const key = documentKeySchema.parse("nested-model");
  const open = async (session: string, pid: number) => {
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
      .poll(async () =>
        (await settle(fleet.roster)).sessions.some((row) => row.sessionId === session),
      )
      .toBe(true);
    let seq = 0;
    const fence = { incarnationId: session, openId: "1", keyEpoch: 0 };
    const target = { kind: "document", key, fence, session } as const;
    let currentPointer: string | null = null;
    await settle(
      mem.controls.revit.setHandler(session, (_sid, req) =>
        Effect.succeed(
          makeOpEnvelope({
            requestId: req.requestId,
            opName: req.opName,
            verdict: "committed",
            effectKnowledge: "confirmed",
            result: {
              state: "bound",
              path: currentPointer,
              set: null,
              from: null,
              username: "test",
            },
          }),
        ),
      ),
    );
    const point = async (pointer: string) => {
      currentPointer = pointer;
      seq++;
      const doc = makeTrackedDoc({
        key,
        openIncarnationId: fence.incarnationId,
        openSequence: 1,
        revisionSequence: seq,
        title: "Model",
        isActive: true,
      });
      await settle(mem.controls.revit.setDocs(session, [doc]));
      await settle(
        mem.controls.revit.pushEvent(
          session,
          makeSseEvent(seq, SSE_EVENT_TYPES.docOpened, doc as never),
        ),
      );
      await expect
        .poll(async () =>
          (await settle(fleet.roster)).documents.some((row) => row.sessionId === session),
        )
        .toBe(true);
      await settle(
        fleet.dispatch({
          requestId: `project-home-${session}-${seq}`,
          intentSha: `sha-${session}-${seq}` as never,
          sessionId: session,
          key: "project.home.get",
          body: {},
          target: { key, fence },
          via: null,
        }),
      );
      await expect
        .poll(
          async () =>
            (await settle(fleet.roster)).documents.find((row) => row.sessionId === session)
              ?.projectHome,
        )
        .toBe(pointer);
    };
    return { point, target };
  };
  const { point, target } = await open("first", 101);
  const handle = async ({ key }: typeof a) => ({
    key,
    revision: (await workspace.view(key, "settings"))?.revision ?? 0,
  });
  const adopt = async (home: typeof a) =>
    settle(
      journal
        .execute(
          settings["settings.adopt"],
          commands["settings.adopt"].input.parse({ work: await handle(home) }),
          by,
        )
        .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
    );
  const apply = async (home: typeof a) =>
    settle(
      journal
        .execute(
          settings["settings.apply"],
          commands["settings.apply"].input.parse({ work: await handle(home) }),
          by,
        )
        .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
    );
  const stage = async (home: typeof a, designFriction: number) => {
    expect((await adopt(home)).state).toBe("succeeded");
    expect(
      await workspace.publish(
        home.key,
        "settings",
        by,
        [{ path: ["fields", "", "edit"], value: { value: JSON.stringify({ designFriction }) } }],
        (await handle(home)).revision,
      ),
    ).toMatchObject({ ok: true });
  };
  const ribbon = () =>
    settle(
      readRibbon(
        {},
        { documentKey: key, bridgeSessionId: target.session, documentFence: target.fence },
        fleet,
      ),
    );
  const saveRibbon = (home: typeof a) =>
    settle(
      journal
        .execute(
          toolbar,
          {
            owner: "toolbar",
            tier: "project",
            path: ["ribbon"],
            value: "page:@pages/demo",
            expectedSha256: null,
            expectedHomeId: home.id,
          },
          by,
          { target },
        )
        .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
    );
  const pods = () => settle(podContextFor({ homesServices: ctx }, fleet, target));
  const latest = async (home: typeof a, relPath: string) => {
    const row = (await homeWriteLog(ctx)).at(-1)!;
    expect(row.at).toEqual({ tier: "project", homeId: home.storage, relPath });
    return row;
  };
  for (const [home, value] of [
    [a, 0.11],
    [b, 0.12],
  ] as const) {
    await point(home.pointer);
    expect(existsSync(home.root)).toBe(false);
    expect(await files.admit(home.key.file)).toBeNull();
    expect(await files.resolve(home.key.file.home)).toBe(home.root);
    expect((await ribbon()).projectSettingsHomeId).toBe(home.id);
    const tiers = () => settle(reads.tiers("ducts", key).pipe(Effect.provide(FeedDepsNoopLayer)));
    expect((await tiers()).find((t) => t.home.tier === "project")?.home).toEqual({
      tier: "project",
      homeId: home.storage,
      label: "proj",
      writable: true,
    });
    await stage(home, value);
    const applied = await apply(home);
    expect(applied.state, JSON.stringify(applied)).toBe("succeeded");
    expect(applied.retirements).toHaveLength(1);
    expect(JSON.parse(readFileSync(home.path, "utf8")).designFriction).toBe(value);
    expect((await tiers()).find((t) => t.home.tier === "project")?.value).toMatchObject({
      designFriction: value,
    });
    expect(projectSettingsHomeId(home.pointer)).toBe(home.id);
    const save = await latest(home, home.key.file.path);
    expect((await undoHome(ctx, save.seq, by)).ok).toBe(true);
    expect(existsSync(home.path)).toBe(false);
    expect((await adopt(home)).state).toBe("succeeded");
    const page = join(home.root, "Pages", "demo");
    mkdirSync(page, { recursive: true });
    writeFileSync(join(page, "index.html"), home.pointer);
    expect((await saveRibbon(home)).state).toBe("succeeded");
    expect((await ribbon()).tiers.find((t) => t.tier === "project")).toMatchObject({
      key: "page:@pages/demo",
      refusal: null,
      href: expect.stringContaining("/pages/demo/"),
    });
    const setting = await latest(home, "Settings/toolbar.json");
    expect((await undoHome(ctx, setting.seq, by)).ok).toBe(true);
    expect(existsSync(home.ribbon)).toBe(false);
    installPod(home);
    const readPod = async () =>
      settle(readMember(member, await pods()).pipe(Effect.provide(NodeFileSystem.layer)));
    const prior = await readPod();
    expect(JSON.parse(prior.content)).toEqual({ source: home.pointer });
    const context = await pods();
    await settle(
      writeMemberOnce(
        { ...member, expectedSha256: prior.sha256, content: '{"saved":true}' },
        context,
        by,
      ),
    );
    expect((await readPod()).content).toBe('{"saved":true}');
    const podWrite = await latest(home, "Pods/sample/" + member.path);
    const undo = await settle(
      throughPodUndoDoor(
        member.pod,
        member.path,
        podWrite.at,
        () => undoHome(ctx, podWrite.seq, by),
        context,
      ).pipe(Effect.provide(NodeFileSystem.layer)),
    );
    expect(undo.ok).toBe(true);
    expect((await readPod()).content).toBe(prior.content);
  }
  await stage(b, 0.13);
  const before = await homeWriteLog(ctx);
  await point(a.pointer);
  expect(await files.admit(b.key.file)).toMatch(/does not resolve/);
  await expect(apply(b)).rejects.toThrow(/does not resolve/);
  await expect(saveRibbon(b)).rejects.toThrow(/home changed/);
  await point(b.pointer);
  writeFileSync(b.path, '{"designFriction":0.2}');
  await expect(apply(b)).rejects.toThrow(/changed since/);
  expect(readFileSync(b.path, "utf8")).toBe('{"designFriction":0.2}');
  const second = await open("second", 102);
  await second.point(a.pointer);
  for (const home of [a, b]) expect(await files.resolve(home.key.file.home)).toBe(home.root);
  await expect(
    settle(reads.projectHome(key).pipe(Effect.provide(FeedDepsNoopLayer))),
  ).rejects.toMatchObject({ problem: "ambiguous" });
  await expect(settle(podContextFor({}, fleet, { kind: "document", key }))).rejects.toMatchObject({
    problem: "ambiguous",
  });
  expect((await pods()).pointer).toBe(b.pointer);
  expect((await settle(podContextFor({}, fleet, second.target))).pointer).toBe(a.pointer);
  expect((await ribbon()).projectSettingsHomeId).toBe(b.id);
  expect(await homeWriteLog(ctx)).toEqual(before);
  expect(readFileSync(decoy.path, "utf8")).toBe("{}");
  expect(readFileSync(decoy.ribbon, "utf8")).toBe("{}");
  expect(
    JSON.parse(readFileSync(join(decoy.root, "Pods", member.pod, member.path), "utf8")),
  ).toEqual({ source: "proj" });
});
