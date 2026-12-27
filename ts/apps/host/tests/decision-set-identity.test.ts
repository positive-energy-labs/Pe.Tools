import revitAnswers from "../../../packages/host-core/tests/project-home-answers.json" with { type: "json" };
import { decisionFoldersSchema, documentKeySchema, LastPerson } from "@pe/host-contracts/agent";
import { useHomesConfig } from "@pe/host-contracts/node/product-paths";
import {
  ActionJournal,
  hostCoreLayer,
  RequestIdentity,
  RevitFleet,
  RevitRead,
  RevitTransport,
  sha256Hex,
  writer,
} from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeSharedPeDb } from "@pe/host-internal/sqlite";
import { Context, Effect, Exit, Layer, Option, Queue, Scope, Stream } from "effect";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import {
  createInMemoryTestLayer,
  makeOpEnvelope,
  makeSseEvent,
  makeTrackedDoc,
} from "../../../packages/host-core/tests/in-memory-layer.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import {
  DesktopHostConfig,
  desktopPeDbPath,
  resolveDesktopHostConfig,
} from "../src/desktop-config.ts";
import { decisionsExecutors } from "../src/decisions-verbs.ts";
import { decisionSets, fileHomes, openedProjectFolders } from "../src/file-homes.ts";
import {
  LastPersonLive,
  lastPersonState,
  recordingPerson,
  sawPerson,
  signInKeeper,
} from "../src/last-person.ts";
import { desktopContentStoreLayer } from "../src/local/content-store.ts";
import { readRibbon } from "../src/ribbon-settings.ts";
import {
  ERROR_CODES,
  SSE_EVENT_TYPES,
  type JsonValue,
  type SseEventEnvelope,
} from "@pe/host-contracts/pe-revit-contract";
import { settle } from "./effect-test.ts";

const SET_A = "a".repeat(32);
const SET_B = "b".repeat(32);

function machine(onTestFinished: (fn: () => void | Promise<void>) => void) {
  const base = mkdtempSync(join(tmpdir(), "pe-identity-"));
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
  onTestFinished(() => {
    useHomesConfig(previous);
  });
  const config = resolveDesktopHostConfig();
  const restart = () => closeSharedPeDb(desktopPeDbPath(config));
  onTestFinished(restart);
  const person = () =>
    settle(
      recordingPerson.pipe(
        Effect.provide(LastPersonLive),
        Effect.provide(DesktopHostConfig.layer(config)),
        Effect.result,
      ),
    );
  return { base, config, state: lastPersonState(config), restart, person };
}

test("The last Revit sign-in outlives a restart, an empty one never replaces it, and a machine that never saw one refuses to record", async ({
  onTestFinished,
}) => {
  const { config, state, restart, person } = machine(onTestFinished);
  const read = () =>
    settle(
      Effect.flatMap(LastPerson, (port) => port.read).pipe(
        Effect.provide(LastPersonLive),
        Effect.provide(DesktopHostConfig.layer(config)),
      ),
    );

  expect(Option.isNone(await read())).toBe(true);
  expect(await person()).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "Refused", problem: "decision.person-unknown", status: 409 },
  });

  sawPerson(state, "kp@firm");
  restart();
  sawPerson(state, "   ");
  sawPerson(state, "");
  expect(await read()).toEqual(Option.some("kp@firm"));
  expect(await person()).toMatchObject({ _tag: "Success", success: "kp@firm" });

  sawPerson(state, "coworker@firm");
  restart();
  expect(await person()).toMatchObject({ _tag: "Success", success: "coworker@firm" });
});

test("A model open from somewhere else asks moved or copy, changes nothing until answered, and a copy gets its own set", async ({
  onTestFinished,
}) => {
  const { base, config, state, person } = machine(onTestFinished);
  const pointer = "Projects/clinic";
  mkdirSync(join(base, pointer), { recursive: true });
  const key = documentKeySchema.parse("clinic-model");
  const fence = { incarnationId: "inc", openId: "1", keyEpoch: 0 };
  const session = {
    sessionId: "s1",
    process: { id: 7, startUtcUnixMs: 1_700_000_000_000, instanceId: "s1" },
    year: 2026,
    sdkSessionId: "s1",
    buildStamp: "test",
    selector: { lane: "test", serviceName: "s1", sourceRoot: null, installedRoot: null },
  };
  let stamp: Record<string, unknown> = {
    ...revitAnswers.movedOrCopy,
    path: pointer,
    set: SET_A,
    username: "kp@firm",
  };
  const asked: string[] = [];
  const frames = await settle(Queue.unbounded<SseEventEnvelope>());
  const makeDoc = () =>
    makeTrackedDoc({
      key,
      openIncarnationId: fence.incarnationId,
      openSequence: Number(fence.openId) || 1,
      revisionSequence: 1,
      title: "Clinic.rvt",
      isActive: true,
    });
  const revit = Layer.succeed(
    RevitTransport,
    RevitTransport.of({
      roster: Stream.make({ sessions: [session], complete: true }).pipe(
        Stream.concat(Stream.never),
      ),
      events: () => Stream.fromQueue(frames),
      listDocs: () => Effect.sync(() => [makeDoc()]),
      invokeOp: (_session, request) => {
        asked.push(request.opName);
        if (request.opName === "project.home.answer")
          stamp = JSON.stringify(request.input ?? {}).includes('"copy"')
            ? { ...stamp, state: "bound", set: SET_B, from: SET_A }
            : { ...stamp, state: "bound" };
        const ranOn = request.expectedFence
          ? {
              key: request.expectedFence.documentKeyId,
              fence: {
                incarnationId: request.expectedFence.openIncarnationId,
                openId: String(request.expectedFence.openSequence),
                keyEpoch: 0,
              },
            }
          : null;
        return Effect.succeed(
          makeOpEnvelope({
            requestId: request.requestId,
            opName: request.opName,
            verdict: "committed",
            effectKnowledge: "confirmed",
            result: stamp as JsonValue,
            metadata: { touched: { kind: "none" }, ...(ranOn ? { ranOn } : {}) },
          }),
        );
      },
      getOp: (_session, requestId) =>
        Effect.succeed(
          makeOpEnvelope({
            requestId,
            opName: "op.unknown",
            verdict: "rejected",
            error: { code: ERROR_CODES.OP_NOT_FOUND, message: "Unknown", retryable: false },
          }),
        ),
      cancelOp: (_session, requestId) =>
        Effect.succeed({
          requestId,
          productId: "Pe.Tools",
          cancelRequested: false,
          alreadySettled: false,
        }),
    }),
  );
  const scope = Scope.makeUnsafe();
  onTestFinished(() => settle(Scope.close(scope, Exit.void)));
  const ports = Layer.mergeAll(
    createInMemoryTestLayer().layer,
    desktopContentStoreLayer({ config }),
    revit,
  );
  const ctx = await settle(
    Layer.buildWithScope(hostCoreLayer().pipe(Layer.provideMerge(ports)), scope),
  );
  const fleet = Context.get(ctx, RevitFleet);
  await settle(Queue.offer(frames, makeSseEvent(1, SSE_EVENT_TYPES.docOpened, makeDoc() as never)));
  const model = async () => (await settle(fleet.roster)).documents[0];
  await expect.poll(async () => (await model())?.title).toBe("Clinic.rvt");
  expect((await model())!.projectHome).toBeUndefined();

  const probe = () =>
    settle(
      Context.get(ctx, RevitRead)
        .native("project.home.get", {
          via: null,
          request: {},
          target: { kind: "document", key, fence, session: session.sessionId },
        })
        .pipe(
          Effect.provide(FeedDepsNoopLayer),
          Effect.provideService(RequestIdentity, {
            requestId: crypto.randomUUID(),
            caller: { kind: "human", via: "local" },
            readOnly: true,
          }),
        ),
    );
  const ribbon = async () =>
    (
      await settle(
        readRibbon(
          {},
          { documentKey: key, bridgeSessionId: session.sessionId, documentFence: fence },
          fleet,
        ),
      )
    ).projectHome;
  const keep = signInKeeper(state);

  await probe();
  await probe();
  expect(await model()).toMatchObject({
    projectHome: pointer,
    projectBinding: { state: "moved-or-copy", set: SET_A, from: null },
  });
  expect(await ribbon()).toBe("moved-or-copy");
  expect(asked).toEqual(["project.home.get", "project.home.get"]);

  expect(await person()).toMatchObject({ _tag: "Failure" });
  keep((await settle(fleet.roster)).documents);
  expect(await person()).toMatchObject({ _tag: "Success", success: "kp@firm" });

  const answered = await settle(
    fleet.dispatch({
      requestId: crypto.randomUUID(),
      intentSha: sha256Hex("answer"),
      sessionId: session.sessionId,
      key: "project.home.answer",
      body: { answer: "copy" },
      target: { key, fence },
      via: null,
    }),
  );
  expect(answered.outcome.kind).toBe("succeeded");
  expect(await model()).toMatchObject({
    projectHome: pointer,
    projectBinding: { state: "bound", set: SET_B, from: SET_A },
  });
  expect(await ribbon()).toBe("ready");

  stamp = { ...revitAnswers.rebind, path: pointer, username: "" };
  await probe();
  expect(await model()).toMatchObject({ projectHome: null, projectBinding: { state: "rebind" } });
  expect(await ribbon()).toBe("rebind");
  keep((await settle(fleet.roster)).documents);
  expect(await person()).toMatchObject({ _tag: "Success", success: "kp@firm" });
});

test("A project folder opens with Revit closed, stays open across a restart, and shows its decision sets", async ({
  onTestFinished,
}) => {
  const { base, config, state, restart } = machine(onTestFinished);
  const folder = join(base, "Projects", "clinic");
  const decisions = join(folder, "Pe.Tools", ".pe", "decisions");
  mkdirSync(join(decisions, SET_A), { recursive: true });
  mkdirSync(join(decisions, "not-a-set"));
  writeFileSync(join(decisions, SET_B), "a file is not a set");

  const scope = Scope.makeUnsafe();
  onTestFinished(() => settle(Scope.close(scope, Exit.void)));
  const ports = Layer.merge(createInMemoryTestLayer().layer, desktopContentStoreLayer({ config }));
  const ctx = await settle(
    Layer.buildWithScope(hostCoreLayer().pipe(Layer.provideMerge(ports)), scope),
  );
  const by = await settle(
    writer({ caller: { kind: "human", via: "local" }, requestId: "open", readOnly: false }).pipe(
      Effect.provide(ctx),
    ),
  );
  const folders = async (input: { open?: string; forget?: string }) =>
    z.object({ result: decisionFoldersSchema }).parse(
      await settle(
        Context.get(ctx, ActionJournal)
          .execute(decisionsExecutors(ctx as never, config)["decisions.folders"]!, input, by)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
    ).result;
  const [listed] = await folders({ open: folder });
  expect(listed).toMatchObject({ folder: "Projects/clinic", sets: [SET_A] });
  const opened = listed!.home!;
  const home = `project:${opened.slice("project:".length)}` as const;
  expect(home).toBe(opened);

  restart();
  const root = realpathSync.native(join(folder, "Pe.Tools"));
  expect(await fileHomes(async () => []).resolve(home)).toBeNull();
  const offline = fileHomes(
    async () => [],
    undefined,
    () => openedProjectFolders(state),
  );
  expect(realpathSync.native((await offline.resolve(home))!)).toBe(root);

  mkdirSync(join(decisions, SET_B.replace("b", "c")));
  expect(await decisionSets(root)).toEqual([SET_A, SET_B.replace("b", "c")].sort());
  expect(await decisionSets(join(base, "Projects"))).toEqual([]);

  const store = join(folder, "Pe.Tools");
  const setsAre = async (sets: string[] | null) =>
    expect(await folders({})).toMatchObject([{ folder: "Projects/clinic", sets }]);
  renameSync(store, join(folder, "Pe 2.Tools"));
  await setsAre([SET_A, SET_B.replace("b", "c")].sort());
  mkdirSync(store);
  await setsAre([SET_A, SET_B.replace("b", "c")].sort());
  const second = join(store, ".pe", "decisions");
  const [setD, setE] = ["d".repeat(32), "e".repeat(32)];
  const [setF, setG] = ["f".repeat(32), "7".repeat(32)];
  for (const name of [
    SET_A,
    `${setD} (1)`,
    ` 2${setG}`,
    `${setF}-old`,
    `${setF} 2025`,
    `Copy of ${setF}`,
    `${setF}0`,
  ])
    mkdirSync(join(second, name), { recursive: true });
  symlinkSync(join(second, SET_A), join(second, setE));
  const every = [SET_A, SET_B.replace("b", "c"), setD, setG].sort();
  await setsAre(every);

  const other = join(base, "Projects", "school");
  mkdirSync(other);
  expect(await folders({ open: other })).toMatchObject([
    { folder: "Projects/clinic", sets: every },
    { folder: "Projects/school", sets: [] },
  ]);
  for (const locked of [second, join(folder, "Pe 2.Tools")]) {
    chmodSync(locked, 0);
    const listed = await folders({});
    chmodSync(locked, 0o700);
    expect(listed).toMatchObject([
      { folder: "Projects/clinic", sets: null },
      { folder: "Projects/school", sets: [] },
    ]);
  }
  await folders({ forget: "Projects/school" });
  rmSync(store, { recursive: true });
  renameSync(join(folder, "Pe 2.Tools"), store);

  renameSync(folder, `${folder}-away`);
  expect(await folders({})).toEqual([{ folder: "Projects/clinic", home: null, sets: null }]);
  expect(await folders({ forget: "Projects/clinic" })).toEqual([]);
  expect(readdirSync(join(`${folder}-away`, "Pe.Tools", ".pe", "decisions"))).toContain(SET_A);
});
