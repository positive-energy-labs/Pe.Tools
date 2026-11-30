import { recordRead } from "../src/read-fences.ts";
import { selectedAct } from "./bridge-fixture.ts";
import { fixtureDocumentKey } from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { regionCode, roomsWork } from "@pe/rooms-contract/product";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import capturedWalk from "@pe/ducts-host/tests/native-recordings/driver-ducts.snapshot.walk.json" with { type: "json" };
import rehearsalRequest from "@pe/ducts-host/tests/native-recordings/fresh-ducts.heal.preview-request.json" with { type: "json" };
import { VOCABULARY } from "@pe/ducts-domain/calc/scoped-snapshot";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { RouteWorkspace } from "@pe/runtime";
import {
  capabilityActOutcomeSchema,
  address,
  catalogWorkSpecs,
  type Caller,
  type Touched,
  type WorkKey,
} from "@pe/agent-contracts";
import { tools } from "@pe/mcps/product-actions";
import { fixtureNative } from "./fixture-native.ts";
import { nativeRecordings, nativeRecordingRequest } from "./native-recordings.ts";
import { testRegistry } from "./effect-test.ts";
import { bindControl } from "../src/control.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { nativeFixture } from "./fans/fans-native.fixture.ts";
import { withRoomsSheet } from "@pe/rooms-host/tests/rooms-sheet";
import { pagesRoute } from "../src/pages-route.ts";
import { createPeRoutes, peCoreRoutes } from "../src/pe-routes.ts";
import { opsCatalogRoute } from "../src/ops-catalog.ts";
import { resolvePodActScript } from "../src/operation-script.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { productPodsRootPath } from "../src/product-paths.ts";
import { stopPackageDiscovery } from "../src/pod-capture.ts";

const terminalSubject = elementSubject(capturedWalk.nodes.find((node) => node.id === 8718801)!);

async function fixture(withPage = false) {
  const dir = await mkdtemp(join(tmpdir(), "pe-write-safety-"));
  const recordings = ["sdk-revit.detail.parameter-links", "sdk-revit.apply.parameter-links"];
  let native = await fixtureNative(join(dir, "native"), ...recordings);
  let socket = await native.connect();
  const makeWorkspace = () =>
    new RouteWorkspace({
      publicationActor: () => ({ kind: "human", via: "local" }),
      registrations: [{ spec: catalogWorkSpecs["parameter-links"] }, { spec: roomsWork }],
      store: fileRouteDocumentStore(stateFixture(join(dir, "work"))),
    });
  let workspace = makeWorkspace();
  const key = {
    binding: "document" as const,
    target: fixtureDocumentKey(address("C:/model.rvt")),
    route: "parameter-links",
  };
  const body = nativeRecordings("sdk-revit.detail.parameter-links").responses[
    "revit.detail.parameter-links"
  ] as any;
  const { id: _id, ...definition } = body.profile.definitions[0];
  const runs = testRegistry();
  const run = { thread: crypto.randomUUID(), turn: "write" };
  runs.register(run);
  bindControl({ runs });
  const caller: Caller = { kind: "pea", context: "safety", thread: run.thread, run, root: run };
  // The thread read the selected open before it writes (owner ruling 5).
  recordRead(caller, selectedAct);
  const pageRoot = join(dir, "pages");
  if (withPage) {
    await mkdir(join(pageRoot, "probe"), { recursive: true });
    await writeFile(join(pageRoot, "probe", "index.html"), "<p>Write safety probe</p>", "utf8");
  }
  const routes = withPage
    ? Layer.mergeAll(
        opsCatalogRoute(() => Effect.die("not navigation")),
        pagesRoute(
          () => pageRoot,
          () => join(dir, "pods"),
        ).pipe(Layer.provide(Layer.succeed(ActionJournalService, native.journal))),
        Layer.unwrap(
          Effect.gen(function* () {
            const { address } = yield* HttpServer.HttpServer;
            if (address._tag === "UnixPathAddress") throw Error("Expected a TCP fixture");
            return peCoreRoutes(
              createPeRoutes({
                workspace,
                registrations: [],
                capabilityAct: {
                  hostBaseUrl: `http://127.0.0.1:${address.port}`,
                  script: (key, _scope, page) => resolvePodActScript(key, page),
                  pages: async () => [],
                  postRevit: async () => {
                    throw Error("Unexpected Revit post");
                  },
                },
              }),
              async () => ({}),
            );
          }),
        ),
      )
    : Layer.empty;
  let post = native.actions({ workspace }, undefined, {}, routes);
  const patch = async (value: unknown) =>
    workspace.publish(
      key,
      "parameter-links",
      [{ path: ["definitions", "authored-extra"], value: { edit: { value } } }],
      (await workspace.read(key, "parameter-links"))?.revision ?? 0,
    );
  await patch(definition);
  const admit = async (id: string, command: string, actor: Caller = caller) => {
    const response = await post(
      {
        id,
        key: command,
        target: { kind: "document", ...selectedAct },
        input: {
          work: { key, revision: (await workspace.read(key, "parameter-links"))!.revision },
        },
      },
      actor,
    );
    expect(response.status, await response.clone().text()).toBeLessThan(400);
    return response.json();
  };
  const submit = async (id: string, command: string, actor: Caller = caller) => {
    await admit(id, command, actor);
    return native.journal.wait(id);
  };
  // Pea's apply asks nobody (ADR 0038): it is admitted and runs.
  const apply = (id = "apply", actor: Caller = caller) =>
    submit(id, "parameter-links.apply", actor);
  return {
    get native() {
      return native;
    },
    get workspace() {
      return workspace;
    },
    get target() {
      return socket.target;
    },
    get otherTarget() {
      const { key, fence } = socket.openDocuments.find((doc) => doc.openId === "other-open")!;
      return { kind: "document" as const, key, fence };
    },
    key,
    caller,
    definition,
    patch,
    admit,
    submit,
    apply,
    send: (body: unknown, actor: Caller = caller) => post(body, actor),
    async bindPage(bound = true, actor?: Caller) {
      const response = await post.request(
        new Request("http://host/pe/pages/probe/binding", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(bound ? { kind: "pinned", key: selectedAct.key } : { kind: "none" }),
        }),
        actor,
      );
      expect(response.status, await response.clone().text()).toBe(200);
    },
    pageAct(key: string, input: unknown, id: string, mode?: "full") {
      return post.request(
        new Request("http://host/pages/probe/act", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            key,
            id,
            mode,
            expectedDocument: selectedAct,
            input,
          }),
        }),
      );
    },
    async page(command: string, workKey: WorkKey = key, id = crypto.randomUUID()) {
      const response = await this.pageAct(
        command,
        {
          work: {
            key: workKey,
            revision: (await workspace.read(workKey, workKey.route))!.revision,
          },
        },
        id,
      );
      expect(response.status, await response.clone().text()).toBeLessThan(400);
      const outcome = capabilityActOutcomeSchema.parse(await response.json());
      if (outcome.kind !== "executed" || outcome.result.kind !== "receipt")
        throw Error(`Expected a Page action receipt: ${JSON.stringify(outcome)}`);
      expect(outcome.result.receipt.id).toBe(id);
      return outcome.result.receipt;
    },
    async restart() {
      const target = socket.target;
      await native.close();
      native = await fixtureNative(join(dir, "native"), ...recordings);
      socket = await native.connect();
      expect(socket.target).toEqual(target);
      workspace = makeWorkspace();
      post = native.actions({ workspace });
      expect(await native.journal.wait("plan")).toMatchObject({ state: "succeeded" });
    },
    async close() {
      runs.closeAll();
      // Completion can race cleanup's Stop; always close the owning transport scope afterward.
      await Promise.allSettled(
        (await native.journal.list())
          .filter((row) => ["running", "waiting", "queued"].includes(row.state))
          .map((row) => native.journal.cancel(row.id)),
      );
      bindControl({ runs: undefined });
      await native.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("R1 a fresh Work handle with identical native intent cannot redeem an older seal", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    const before = (await f.workspace.read(f.key, "parameter-links"))!;
    expect(await f.workspace.publish(f.key, "parameter-links", [], before.revision)).toMatchObject({
      ok: true,
      revision: before.revision + 1,
    });
    expect((await f.workspace.read(f.key, "parameter-links"))!.doc).toEqual(before.doc);
    expect(await f.apply()).toMatchObject({
      state: "failed",
      notDispatched: true,
      refusal: { code: "preview.stale" },
    });
    expect(f.native.calls.some((c) => c.key === "revit.apply.parameter-links")).toBe(false);
  } finally {
    await f.close();
  }
});

test("a released Page pin can run a declared ReadOnly full script but cannot write", async () => {
  const f = await fixture(true);
  const pod = join(productPodsRootPath(), "release-probe");
  try {
    await mkdir(pod, { recursive: true });
    await writeFile(
      join(pod, "pod.json"),
      JSON.stringify({
        id: "release-probe",
        entrypoints: [
          { sourcePath: "Read.csx", mode: "ReadOnly" },
          { sourcePath: "Write.csx", mode: "WriteTransaction" },
        ],
      }),
    );
    await writeFile(join(pod, "Read.csx"), "Result(1);");
    await writeFile(join(pod, "Write.csx"), "Result(2);");
    f.native.select("retained-script-Succeeded", "retained-host-ops-catalog");
    f.native.reportTouched("scripting.execute", { kind: "none" });
    bindControl({ acquired: () => "script-acquisition" });
    await f.bindPage(true, f.caller);
    bindControl({ acquired: () => null });
    const id = crypto.randomUUID();
    const read = await f.pageAct("script:@release-probe/Read.csx", {}, id, "full");
    const answer = await read.json();
    expect(answer, JSON.stringify(answer)).toMatchObject({
      kind: "executed",
      result: {
        kind: "receipt",
        receipt: {
          id,
          state: "succeeded",
          basis: null,
          effects: [],
          caller: { kind: "page", page: "page:@pages/probe" },
          target: { kind: "document", ...selectedAct },
          input: { permissionMode: "ReadOnly" },
        },
      },
    });
    const refusedId = crypto.randomUUID();
    const write = await f.pageAct(
      "script:@release-probe/Write.csx",
      { permissionMode: "ReadOnly" },
      refusedId,
      "full",
    );
    const denied = await write.json();
    expect(denied, JSON.stringify(denied)).toMatchObject({
      kind: "refused",
      code: "grant.required",
    });
    expect(await f.native.journal.list(undefined, refusedId)).toEqual([]);
    expect(f.native.calls.filter(({ key }) => key === "scripting.execute")).toMatchObject([
      { input: { sourcePath: "Read.csx", permissionMode: "ReadOnly" } },
    ]);
  } finally {
    bindControl({ acquired: () => null });
    await f.close();
    stopPackageDiscovery();
    await rm(pod, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "R8 Page trust after a suspended preparation: revoked=%s",
  async (revoke) => {
    const f = await fixture(true);
    let release = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.bindPage();
      const plan = await f.page("parameter-links.apply.plan");
      expect(await f.native.journal.wait(plan.id)).toMatchObject({
        state: "succeeded",
        caller: { kind: "page" },
      });
      let held = false;
      f.native.onRequest(async (key) => {
        if (key === "revit.detail.parameter-links") {
          held = true;
          await hold;
        }
      });
      const id = crypto.randomUUID();
      const apply = f.page("parameter-links.apply", f.key, id);
      await vi.waitFor(async () =>
        expect(held, JSON.stringify(await f.native.journal.list(undefined, id))).toBe(true),
      );
      if (revoke) await f.bindPage(false);
      release();
      const receipt = await apply;
      expect(receipt, JSON.stringify(receipt)).toMatchObject(
        revoke
          ? { state: "failed", notDispatched: true, refusal: { kind: "trust" } }
          : { state: "succeeded" },
      );
      expect(f.native.calls.filter((c) => c.key === "revit.apply.parameter-links")).toHaveLength(
        revoke ? 0 : 1,
      );
    } finally {
      release();
      await f.close();
    }
  },
);

test("E2 a repeated action id preserves exact intent and refuses a changed target without redispatch", async () => {
  const f = await fixture();
  try {
    const before = await f.submit("plan", "parameter-links.apply.plan");
    expect(before).toMatchObject({ state: "succeeded" });
    expect(await f.submit("plan", "parameter-links.apply.plan")).toEqual(before);
    const response = await f.send({
      id: "plan",
      key: "parameter-links.apply.plan",
      target: f.otherTarget,
      input: {
        work: {
          key: f.key,
          revision: (await f.workspace.read(f.key, "parameter-links"))!.revision,
        },
      },
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await response.text()).toContain("conflicts with its admitted intent or target");
    expect(await f.native.journal.wait("plan")).toEqual(before);
    expect(f.native.calls).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("R4 a received change still queued in the mark tail refuses the sealed write", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    const change = f.native.changeAfterPreparation("apply", 200);
    const receipt = await f.apply();
    change.stop();
    expect(change.injected()).toBe(true);
    expect(receipt).toMatchObject({ state: "failed", notDispatched: true });
    expect(f.native.calls.some((c) => c.key === "revit.apply.parameter-links")).toBe(false);
  } finally {
    await f.close();
  }
});

test("R7 two apply admissions cannot both redeem the same reviewed Plan", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    const [first, second] = await Promise.all([f.apply("first"), f.apply("second")]);
    expect([first.state, second.state].sort()).toEqual(["failed", "succeeded"]);
    expect([first, second].find((row) => row.state === "failed")).toMatchObject({
      notDispatched: true,
    });
    expect(f.native.calls.filter((c) => c.key === "revit.apply.parameter-links")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("R2 a preparation dependency moved after the Plan is rederived before writing", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    f.native.select("sdk-earlier-parameter-links");
    expect(await f.apply()).toMatchObject({
      state: "failed",
      notDispatched: true,
      refusal: { code: "preview.stale" },
    });
    expect(f.native.calls.some((c) => c.key === "revit.apply.parameter-links")).toBe(false);
  } finally {
    await f.close();
  }
});

test("R3 a new host observation epoch cannot redeem a persisted plan", async () => {
  const f = await fixture();
  try {
    const human: Caller = { kind: "human", via: "local" };
    expect(await f.submit("plan", "parameter-links.apply.plan", human)).toMatchObject({
      state: "succeeded",
    });
    await f.restart();
    expect(await f.apply("apply", human)).toMatchObject({ state: "failed", notDispatched: true });
    expect(f.native.calls.some((c) => c.key === "revit.apply.parameter-links")).toBe(false);
  } finally {
    await f.close();
  }
});

test("R5 a real native rehearsal receipt cannot substitute for the declared Plan", async () => {
  const capEnds = new Set(
    rehearsalRequest.groups.flatMap((group) => group.items.map((item) => item.end)),
  );
  // This fixture supplies the flow readings necessary to exercise the recorded rehearsal.
  const rehearsalWalk = {
    ...capturedWalk,
    vocabulary: VOCABULARY,
    systems: capturedWalk.systems.map((system) =>
      system.name === "SA 1" ? { ...system, isWellConnected: true } : system,
    ),
    segments: capturedWalk.segments.map((segment) => ({
      ...segment,
      connectors: segment.connectors.map((connector) =>
        capEnds.has(`${segment.id}:${connector.index}`) ? { ...connector, flowCfm: 0 } : connector,
      ),
    })),
  };
  const f = await nativeFixture("test", (key) =>
    key === "ducts.snapshot.walk" ? rehearsalWalk : undefined,
  );
  try {
    f.select("fresh-ducts.heal.preview", "fresh-ducts.heal");
    expect(
      await f.saved.apply(
        { ...f.key, route: "fans" },
        "fans",
        { kind: "human", via: "local" },
        [{ path: ["flows", terminalSubject, "edit"], value: { value: 250 } }],
        0,
      ),
    ).toMatchObject({ ok: true });
    const staged = await f.saved.apply(
      f.key,
      "duct-systems",
      { kind: "human", via: "local" },
      [{ path: ["writeIntent", "edit"], value: { value: { groups: ["group:g8718801"] } } }],
      0,
    );
    if (!staged.ok) throw Error(JSON.stringify(staged));
    const input = { work: { key: f.key, revision: staged.revision } };
    for (const [id, key] of [
      ["rehearsal", "ducts.rehearse-heal"],
      ["apply", "ducts.apply-heal"],
    ]) {
      const response = await f.post("/actions", {
        id,
        key,
        target: { ...f.target, session: f.session },
        input,
      });
      expect(response.status, await response.clone().text()).toBeLessThan(400);
      const receipt = await f.journal.wait(id);
      if (id === "rehearsal") {
        expect(receipt, JSON.stringify(receipt)).toMatchObject({
          state: "succeeded",
          result: { value: { previewOnly: true } },
        });
        if (receipt.state !== "succeeded") throw Error(JSON.stringify(receipt));
        expect(receipt.result).not.toHaveProperty("seal");
      } else
        expect(receipt, JSON.stringify(receipt)).toMatchObject({
          state: "failed",
          notDispatched: true,
          refusal: { code: "preview.stale" },
        });
    }
    expect(f.dispatched.filter((call) => call.key === "ducts.heal.preview")).toHaveLength(1);
    expect(f.dispatched.filter((call) => call.key === "ducts.heal")).toEqual([]);
  } finally {
    await f.close();
  }
});

// K1a: only a running action fences an overlap, so a terminal unknown write no longer blocks one.
test("E3/E4 a lost delivered write stays unknown and no longer blocks a fresh overlapping action", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    f.native.loseNextReply("revit.apply.parameter-links");
    const original = await f.apply();
    expect(original, JSON.stringify(original)).toMatchObject({
      state: "unknown",
      steps: expect.arrayContaining([
        expect.objectContaining({
          key: "revit.apply.parameter-links",
          state: "unknown",
          dispatchedAt: expect.any(String),
        }),
      ]),
    });
    const reconnected = await f.native.connect();
    await f.native.deliverLostReply(reconnected);
    expect(await f.native.journal.wait("apply")).toEqual(original);
    expect(await f.submit("new-plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    await f.admit("overlap", "parameter-links.apply");
    const next = await f.native.journal.wait("overlap");
    expect(next, JSON.stringify(next)).not.toHaveProperty("notDispatched");
    expect(
      f.native.calls.filter((call) => call.key === "revit.apply.parameter-links"),
    ).toHaveLength(2);
    expect(await f.native.journal.wait("apply")).toEqual(original);
  } finally {
    await f.close();
  }
});

test("E3 late native refusal cannot erase a delivered write, and the terminal write fences nothing", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    f.native.refuseNextDeliveredReply("revit.apply.parameter-links");
    const original = await f.apply();
    const step = original.steps.find((step) => step.key === "revit.apply.parameter-links");
    expect(step).toMatchObject({
      state: "unknown",
      dispatchedAt: expect.any(String),
      nativeOutcome: "RefusedQueueDisposed",
    });
    expect(step).not.toHaveProperty("notDispatched");
    expect(original).toMatchObject({ state: "unknown" });
    expect(original).not.toHaveProperty("notDispatched");
    expect(await f.submit("new-plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    await f.admit("overlap", "parameter-links.apply");
    const next = await f.native.journal.wait("overlap");
    expect(next, JSON.stringify(next)).not.toHaveProperty("notDispatched");
    expect(
      f.native.calls.filter((call) => call.key === "revit.apply.parameter-links"),
    ).toHaveLength(2);
    expect(await f.native.journal.wait("apply")).toEqual(original);
  } finally {
    await f.close();
  }
});

test("E7 recovery reads the original native UUID and never dispatches a second write", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    const touched: Touched = {
      kind: "wrote",
      transactions: ["Apply parameter links"],
      added: 0,
      modified: 1,
      deleted: 0,
    };
    f.native.reportTouched("revit.apply.parameter-links", touched);
    f.native.loseNextReply("revit.apply.parameter-links");
    const original = await f.apply();
    expect(original).toMatchObject({
      state: "unknown",
      steps: expect.arrayContaining([
        expect.objectContaining({
          transport: "bridge",
          touched: { kind: "unknown", reason: "process-exit" },
        }),
      ]),
    });
    f.native.makeLostReplyRecoverable();
    const connection = await f.native.connect();
    await f.native.deliverLostReply(connection);
    // The connect itself asks; a second caller of recover would only race it. Recovery never re-runs
    // the executor, so with its step answered the row is incomplete, not a guessed success.
    await vi.waitFor(
      async () =>
        expect(await f.native.journal.wait(original.id)).toMatchObject({ state: "incomplete" }),
      { timeout: 10_000 },
    );
    // The fake pid is already dead, so its late socket reply may be unknown to the mailbox.
    // The exact op receipt must still replace that host-created uncertainty, without a new write.
    expect(await f.native.journal.wait(original.id)).toMatchObject({
      steps: expect.arrayContaining([
        expect.objectContaining({
          key: "revit.apply.parameter-links",
          state: "succeeded",
          transport: "bridge",
          bridgeReply: "touched",
          touched,
        }),
      ]),
    });
    expect(await f.native.journal.wait(original.id)).toMatchObject({ state: "incomplete" });
    expect(f.native.calls.filter((c) => c.key === "revit.apply.parameter-links")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("C6 a bridge connect settles a lost reply's row with one SDK read and no second write", async () => {
  const f = await fixture();
  try {
    expect(await f.submit("plan", "parameter-links.apply.plan")).toMatchObject({
      state: "succeeded",
    });
    const touched: Touched = {
      kind: "wrote",
      transactions: ["Apply parameter links"],
      added: 0,
      modified: 1,
      deleted: 0,
    };
    f.native.reportTouched("revit.apply.parameter-links", touched);
    f.native.loseNextReply("revit.apply.parameter-links");
    const original = await f.apply();
    expect(original).toMatchObject({ state: "unknown" });
    f.native.makeLostReplyRecoverable();
    const reads = f.native.opResultReads;
    // Revit comes back: nothing but the connect asks about the row.
    await f.native.connect();
    await vi.waitFor(
      async () =>
        expect(await f.native.journal.wait(original.id)).toMatchObject({ state: "incomplete" }),
      { timeout: 10_000 },
    );
    const settled = await f.native.journal.wait(original.id);
    expect(settled.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "revit.apply.parameter-links",
          state: "succeeded",
          bridgeReply: "touched",
          touched,
        }),
      ]),
    );
    // parameter-links.apply retires no Work cells; journal-recovery-continuation covers retirement.
    expect(f.native.opResultReads - reads).toBe(1);
    expect(f.native.calls.filter((c) => c.key === "revit.apply.parameter-links")).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("E9 a queued Page command loses authority before its first effect", async () => {
  const f = await fixture(true);
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let stop = () => {};
  let pin: import("@pe/agent-contracts").DocumentActTarget | null = f.target;
  try {
    await f.bindPage();
    bindControl({ pagePin: async () => pin });
    withRoomsSheet(f.workspace);
    f.native.select("fresh-rooms.write");
    const rooms = { ...f.key, route: "rooms" };
    const request = nativeRecordingRequest("fresh-rooms.write");
    f.native.reportTrackedRooms(request.regions.map((room: { uniqueId: string }) => room.uniqueId));
    expect(
      await f.workspace.publish(
        rooms,
        "rooms",
        request.regions.map((room: { uniqueId: string; name: string }) => ({
          path: ["name", regionCode(room.uniqueId)],
          value: { edit: { value: room.name } },
        })),
        0,
      ),
    ).toMatchObject({ ok: true });
    const firstPlan = await f.page("parameter-links.apply.plan");
    expect(await f.native.journal.wait(firstPlan.id)).toMatchObject({ state: "succeeded" });
    const secondPlan = await f.page("sheet.plan", rooms);
    const receipt = await f.native.journal.wait(secondPlan.id);
    expect(receipt, JSON.stringify(receipt)).toMatchObject({ state: "succeeded" });
    let held = false;
    f.native.onRequest(async (key) => {
      if (key === "revit.apply.parameter-links") {
        held = true;
        await hold;
      }
    });
    const firstId = crypto.randomUUID();
    const first = f.page("parameter-links.apply", f.key, firstId);
    await vi.waitFor(() => expect(held).toBe(true));
    const secondId = crypto.randomUUID();
    const second = f.page("sheet.apply", rooms, secondId);
    // The journal reports running while waitForTurn holds it before preparation/effects.
    await vi.waitFor(async () =>
      expect((await f.native.journal.list(undefined, secondId))[0]).toMatchObject({
        state: "running",
        prepared: { state: "unprepared" },
        steps: [],
      }),
    );
    stop = f.native.journal.subscribe({ kinds: ["action"] }, (receipt) => {
      if (
        receipt.body.kind === "action" &&
        receipt.body.value.id === firstId &&
        receipt.body.value.state === "succeeded"
      )
        pin = null;
    });
    release();
    expect(await first).toMatchObject({ state: "succeeded" });
    const queued = await second;
    expect(queued, JSON.stringify(queued)).toMatchObject({
      state: "failed",
      notDispatched: true,
      refusal: { kind: "trust" },
    });
    expect(f.native.calls.filter((call) => call.key === "rooms.write")).toEqual([]);
  } finally {
    stop();
    release();
    await f.close();
  }
});
