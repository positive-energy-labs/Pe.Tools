import { seedMountedWork } from "#/shell/mounted-journey.test-support";
/// <reference lib="es2024.collection" />
import { hostState } from "../../../host/src/host-ownership.ts";
import { mkdtemp, stateFixture } from "../../../../tests/isolated-home/storage.ts";
import { fixtureTimeline } from "../shell/fixture-work-door";
import { testAddress, testAdmission, withTestHistory } from "../shell/route-address.test-support";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture";
import { refusalOf, valueOf } from "@pe/web-kernel/route/typed-route";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import { snapshot as workSnapshot } from "../../../host/tests/host-read-graph.test-support";
import { stableFanKey } from "@pe/ducts-web/calc/model";
import { join } from "node:path";
import { Context, Layer } from "effect";
import { HttpRouter } from "effect/http";
// Host-only dependency: this HTTP journey lives beside web route journeys.
import {
  NodeHttpClient,
  NodeServices,
} from "../../../host/node_modules/@effect/platform-node/dist/index.js";
import { expect, test, vi } from "vite-plus/test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { journalAt, callRouteOver } from "../../../host/tests/effect-test";
import { fixtureNative } from "../../../host/tests/fixture-native";
import {
  actionReceiptSchema,
  workFingerprintSchema,
  type Caller,
  type WorkKey,
  type WorkWrite,
  type RouteStateWriteResult,
} from "@pe/agent-contracts";
import { peRouteUrl } from "@pe/agent-contracts/pe-api";
import { withInvocationContext } from "@pe/runtime/context";
import { fixture, ref, path, who, gate } from "../../../host/tests/host-read-graph.test-support";
import { builtinEnrollments } from "../../../host/src/builtin-enrollment";
import { nativeReadRoot } from "../../../host/src/app";
import { RevitBridgeLive } from "../../../host/src/bridge";
import { HomeFiles } from "@pe/host-internal/home-files";
import { HostDocumentMarks } from "../../../host/src/document-marks";
import { PictureCaptureStore } from "../../../host/src/captures-route";
import { createPeRoutes } from "../../../host/src/pe-routes";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { bindControl } from "../../../host/src/control";
import { testRegistry } from "../../../host/tests/effect-test";
import { module as fans } from "@pe/fans-web/route";
import { direct, mountTypedRoute, planned } from "../shell/typed-mount";
import { handle } from "@pe/agent-contracts/handle";
import type { PlaceInput } from "../shell/typed-address";
import { createWorkFeedClient } from "../shell/work-feed-client";
import { routeInput } from "./host";
import type { Readings } from "../host/resource-stream";
import type { UseSource } from "@pe/agent-contracts/route";
import { scrollBody, type DrawContext, type TypedRoute } from "@pe/web-kernel/route/typed-route";

const terminals = workSnapshot.nodes.filter((node) => node.kind === "terminal");
const terminalA = elementSubject(terminals[0]!);
const terminalB = elementSubject(terminals[1]!);

test("JZ fixture HTTP boundary refuses uncataloged, undeclared and invalid native requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "jz-fixture-admission-"));
  const native = await fixtureNative(dir, "fresh-schedule-02-revit.catalog.schedules");
  const post = (body: unknown) =>
    native.transport.fetch(
      new Request("http://fixture/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  try {
    const key = "revit.catalog.schedules";
    expect((await post({ key, action: `native:${key}`, request: {} })).status).toBe(200);
    const undeclared = await post({ key, action: "schedule.grid.read", request: {} });
    expect(undeclared.status).toBe(409);
    expect(await undeclared.text()).toContain("does not declare native leaf");
    const uncataloged = await post({
      key: "fixture.unknown",
      action: "takeoffs.adopt",
      request: {},
    });
    expect(uncataloged.status).toBe(409);
    expect(await uncataloged.text()).toContain("not in the generated catalog");
    const invalid = await post({
      key,
      action: `native:${key}`,
      request: { budget: { maxEntries: "invalid" } },
    });
    expect(invalid.status).toBe(409);
    expect(await invalid.text()).toContain("maxEntries");
  } finally {
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Only recorded native inputs and the address bar are adapters. Work, HTTP, SSE,
// the action registry, consent, journal and typed mount all run their production code.
async function journey(module: TypedRoute = fans) {
  const host = await fixture(true);
  const documentKey = fixtureDocumentKey(path);
  const roster = await host.send(0, []);
  const fan = roster.value!.data.fans.rows.find((row) => row.mark === "MUAS-1")!;
  const journal = journalAt(join(host.dir, "actions.jsonl"), Date.now);
  const runs = testRegistry();
  bindControl({ runs, acquired: () => null });
  const web = HttpRouter.toWebHandler(
    callRouteOver(journal, undefined, { workspace: host.workspace }).pipe(
      nativeReadRoot(),
      Layer.provide(Layer.mergeAll(HomeFiles.layer(hostState().home), HostDocumentMarks.layer)),
      Layer.provideMerge(PictureCaptureStore.layer(stateFixture(join(host.dir, "pictures")))),
      HttpRouter.provideRequest(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
      Layer.provideMerge(RevitBridgeLive),
    ),
    { disableLogger: true },
  );
  const api = createPeRoutes({
    workspace: host.workspace,
    journal,
    registrations: [],
    navigation: {
      documents: async () => [{ ...ref, key: documentKey, address: path }],
    },
  });
  const request = (url: string, body?: unknown, caller: Caller = who, headers = {}) => {
    const req = new Request(new URL(url, "http://host"), {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return withInvocationContext({ caller }, () =>
      url.startsWith("/actions") || url === "/call"
        ? web.handler(req, Context.make(RequestIdentity, admittedRequestIdentity(caller, {})))
        : api.fetch(req),
    );
  };
  const streams = new Set<() => void>();
  let streamHeld = false;
  const streamQueue: (() => void)[] = [];
  const source: Readings = {
    subscribe(reading, deliver) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
        closed = false;
      const stop = () => {
        closed = true;
        void reader?.cancel();
        streams.delete(stop);
      };
      streams.add(stop);
      void (async () => {
        const url = new URL(peRouteUrl("resources.stream", {}), "http://host");
        url.searchParams.set("keys", JSON.stringify([reading]));
        const response = await request(url.pathname + url.search);
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        reader = response.body!.getReader();
        if (closed) return void reader.cancel();
        let buffer = "";
        const decoder = new TextDecoder();
        while (!closed) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            for (const line of frame.split("\n"))
              if (line.startsWith("data: ")) {
                const frame = JSON.parse(line.slice(6));
                if (streamHeld) streamQueue.push(() => deliver(frame));
                else deliver(frame);
              }
          }
        }
      })();
      return stop;
    },
    dirty() {},
  };
  const write = async (key: WorkKey, body: WorkWrite, caller: Caller = who) => {
    const response = await request(
      peRouteUrl("work.apply", routeInput(key.route, key)),
      body,
      caller,
    );
    const value = await response.json();
    return (response.ok ? value : (value.error?.details ?? value)) as RouteStateWriteResult;
  };
  let heldWrite: ReturnType<typeof gate> | undefined;
  let beforeWrite: ReturnType<typeof gate> | undefined;
  let answered: { key: string; result: unknown; held?: ReturnType<typeof gate> } | undefined;
  const submits: string[] = [];
  const writes: WorkWrite[] = [];
  const work = createWorkFeedClient(source, {
    write: async (key, body) => {
      const held = heldWrite;
      heldWrite = undefined;
      writes.push(structuredClone(body));
      const before = beforeWrite;
      beforeWrite = undefined;
      if (before) {
        before.entered.resolve();
        await before.release.promise;
      }
      const result = await write(key, body);
      if (held) {
        held.entered.resolve();
        await held.release.promise;
      }
      return result;
    },
    submit: async (command) => {
      submits.push(command.key);
      if (answered?.key === command.key) {
        const held = answered.held;
        answered.held = undefined;
        if (held) {
          held.entered.resolve();
          await held.release.promise;
        }
        return actionReceiptSchema.parse({
          state: "succeeded",
          result: answered.result,
          id: command.id,
          key: command.key,
          caller: who,
          basis: null,
          target: command.target,
          input: command.input,
          steps: [],
          prepared: { state: "unprepared" },
          recovery: [],
          startedAt: new Date().toISOString(),
        });
      }
      const response = await request("/actions", command);
      expect([200, 202], await response.clone().text()).toContain(response.status);
      await journal.wait(command.id);
      const settled = await request(`/actions?id=${command.id}`);
      return actionReceiptSchema.parse((await settled.json())[0]);
    },
  });
  let generation = 0,
    current = true;
  const pending = new Set<Promise<void>>();
  const read: UseSource = {
    kind: "use",
    open(ctx, deliver) {
      const id = ++generation;
      const task = host
        .send(id, (ctx.args as { fan: string[] }).fan, undefined, `jw-${id}`)
        .then((value) => {
          deliver({ kind: "complete", value, revision: value.version });
        });
      pending.add(task);
      void task.finally(() => pending.delete(task));
      return () => {};
    },
  };
  const fingerprint = workFingerprintSchema.parse(
    `builtin-closure:${builtinEnrollments.find((e) => e.routeKey === "fans")!.closure.fingerprint}`,
  );
  const input: Omit<PlaceInput, "address"> = {
    admission: testAdmission,
    target: { kind: "document", ref, key: documentKey, fence: fixtureFence(ref) },
    fixture: null,
    work: { address: path, open: ref },
    custody: { current: () => current },
  };
  const mounts: ReturnType<typeof mountTypedRoute>[] = [];
  const mount = (
    readOnly = false,
    place: Partial<PlaceInput> = {},
    ports: Parameters<typeof mountTypedRoute>[3] = {},
    candidate: TypedRoute = module,
  ) => {
    const address = testAddress({
      fan: JSON.stringify({ kind: "ids", ids: [stableFanKey(fan)] }),
    });
    const m = mountTypedRoute(candidate, { ...input, address, ...place, readOnly }, fingerprint, {
      work,
      timeline: fixtureTimeline(host.workspace),
      sources: { "fans.calc": read },
      ...ports,
    });
    mounts.push(m);
    m.subscribe(() => {});
    return m;
  };
  const m = mount();
  const ready = () => {
    // The recorded HTTP read adapter has no graph invalidation socket. Use the
    // route's explicit Refresh door after a Work acknowledgement.
    m.refresh();
    return vi.waitFor(
      () => {
        expect(m.value()).toMatchObject({ state: "ready" });
        expect(m.urlCurrent()).toBe(true);
        expect(m.timeline()).not.toBeNull();
        if (m.owner()?.ready) expect(m.problem()).toBeNull();
      },
      { timeout: 20_000 },
    );
  };
  const cells = () =>
    m.draw("calc-inputs", (ctx) => ctx.cells) as DrawContext<any, any, any, any>["cells"];
  const key = () => m.owner()!.handle!.key;
  return {
    host,
    journal,
    request,
    write,
    runs,
    m,
    mount,
    ready,
    cells,
    key,
    writes,
    settle: () => Promise.allSettled([...pending]),
    holdBeforeWrite() {
      beforeWrite = gate();
      return beforeWrite;
    },
    holdStream() {
      streamHeld = true;
    },
    flushStream() {
      streamHeld = false;
      streamQueue.splice(0).forEach((deliver) => deliver());
    },
    holdWrite() {
      heldWrite = gate();
      return heldWrite;
    },
    /** The door answers `key` itself with `result`, and never asks the host. */
    answer(key: string, result: unknown) {
      answered = { key, result };
    },
    /** Holds the next answered submit at the door. */
    holdSubmit() {
      answered!.held = gate();
      return answered!.held;
    },
    submits,
    depart() {
      current = false;
    },
    async start() {
      await ready();
      await vi.waitFor(() => expect(m.owner()?.absent).toBe(true));
      // Ruling 2026-11-10: /fans owns only its own Work; /ducts' is never staged from here.
      expect(m.owner("duct-systems")).toBeUndefined();
      await seedMountedWork(m, host.workspace);
      await vi.waitFor(() => expect(m.owner()?.ready).toBe(true));
      await ready();
    },
    async close() {
      // Refused intents outlive a Place in production, but not this disposable host fixture.
      mounts.forEach((m) => m.pendingEdits().forEach((intent) => m.discardIntent(intent.id)));
      mounts.forEach((m) => m.dispose());
      streams.forEach((stop) => stop());
      await Promise.allSettled([...pending]);
      runs.closeAll();
      await web.dispose();
      await journal.close();
      await host.close();
    },
  };
}

test("the first edit refuses without Place admission or with a stale captured shell basis", async () => {
  const j = await journey();
  try {
    let current = true;
    const stale = j.mount(false, {
      admission: { ...testAdmission, capture: () => () => current },
    });
    const detached = j.mount(false, { admission: null });
    const draw = (mount: typeof stale) =>
      mount.draw("calc-inputs", (ctx) => ctx.cells) as ReturnType<typeof j.cells>;
    for (const mount of [stale, detached]) await mount.whenReady();
    await vi.waitFor(() => expect(stale.owner()?.absent).toBe(true));
    const cell = draw(stale).at(["flows", terminalA]);
    expect(cell.refusal).toBeNull();
    current = false;
    expect(await cell.stage(270)).toMatchObject({
      code: "refused",
      message: "Stale accepted Work basis",
    });
    expect(await draw(detached).at(["flows", terminalA]).stage(270)).toMatchObject({
      code: "unavailable",
      message: "This route has no active Place",
    });
    expect(j.submits).not.toContain("work.start");
  } finally {
    await j.close();
  }
});

test("JZ release reads preserves Work edits until departure or disposal", async () => {
  const j = await journey();
  try {
    await j.start();
    const cells = j.cells(),
      token = cells.basis!;
    const detached = j.mount(false, { admission: null });
    await detached.whenReady();
    expect(detached.value()).toMatchObject({ state: "ready" });
    expect(detached.draw("calc-inputs", (ctx) => ctx.cells.basis)).toBeNull();
    await expect(detached.whenWritable()).rejects.toThrow("This route has no active Place");
    const revision = j.m.owner()!.handle!.revision;
    j.m.release();
    expect(j.m.current(token)).toBe(true);
    expect(
      await cells.at(["flows", terminalA]).stage(270, { label: "Edit after read release" }),
    ).toBeNull();
    expect(j.m.available()).toBe(true);
    expect(j.m.owner()!.handle!.revision).toBe(revision + 1);
    expect(j.m.owner()!.doc.flows[terminalA].edit.value).toEqual(270);
    // Read release does not relax the captured revision fence.
    expect(await cells.at(["flows", terminalA]).stage(280, { label: "Old draw" })).toMatchObject({
      code: "refused",
    });
    const reopened = j.mount(false, { custody: { current: () => true } });
    await vi.waitFor(() => expect(reopened.owner()?.ready).toBe(true));
    expect(reopened.owner()!.handle!.revision).toBe(revision + 1);
    expect(reopened.owner()!.doc.flows[terminalA].edit.value).toEqual(270);
    const stop = j.m.subscribe(() => {});
    stop();
    await j.ready();
    const retained = j.cells().at(["flows", terminalA]);
    j.depart();
    expect(await retained.stage(290, { label: "After departure" })).toMatchObject({
      code: "refused",
    });
    await vi.waitFor(() => expect(reopened.workBasis()).toBeTruthy());
    const disposedCell = (
      reopened.draw("calc-inputs", (ctx) => ctx.cells) as DrawContext<any, any, any, any>["cells"]
    ).at(["flows", terminalA]);
    reopened.dispose();
    expect(await disposedCell.stage(300, { label: "After disposal" })).toMatchObject({
      code: "refused",
    });
    expect(reopened.owner()!.handle!.revision).toBe(revision + 1);
    expect(reopened.owner()!.doc.flows[terminalA].edit.value).toEqual(270);
  } finally {
    await j.close();
  }
}, 60_000);

test("JW1 edit typed flows and race two atomic HTTP writes at the accepted revision", async () => {
  const j = await journey();
  try {
    await j.start();
    expect(
      await j.cells().at(["flows", terminalA]).stage(240, { label: "Terminal A airflow" }),
      "H02: typed flow commits",
    ).toBeNull();
    await j.ready();
    const before = structuredClone(j.m.owner()!.doc);
    const expectedRevision = j.m.owner()!.handle!.revision;
    const malformed = await j.write(j.key(), {
      kind: "apply",
      expectedRevision,
      press: crypto.randomUUID(),
      patches: [
        { path: ["flows", terminalA, "edit"], value: { value: { cfm: "wrong" } } },
        { path: ["undeclared"], value: 1 },
      ],
    });
    expect(malformed, "H02: malformed values and undeclared fields refuse at HTTP").toMatchObject({
      ok: false,
    });
    expect(j.m.owner()!.doc, "H08: malformed batch changes no path").toEqual(before);
    const contenders = await Promise.all(
      [410, 520].map((cfm) =>
        j.write(j.key(), {
          kind: "apply",
          expectedRevision,
          press: crypto.randomUUID(),
          label: `Set both flows to ${cfm}`,
          patches: [terminalA, terminalB].map((id) => ({
            path: ["flows", id, "edit"],
            value: { value: cfm },
          })),
        }),
      ),
    );
    expect(
      contenders.filter((r) => r.ok),
      "H08: exactly one concurrent revision is acknowledged",
    ).toHaveLength(1);
    expect(
      contenders.filter((r) => !r.ok),
      "H08: the other writer is refused",
    ).toHaveLength(1);
    await vi.waitFor(() => expect(j.m.owner()!.handle!.revision).toBe(expectedRevision + 1));
    await j.ready();
    expect(
      j.m.owner()!.doc.flows[terminalA].edit.value,
      "H08: both paths belong to the same atomic winner",
    ).toEqual(j.m.owner()!.doc.flows[terminalB].edit.value);
  } finally {
    await j.close();
  }
}, 60_000);

test("JM B06 complete an acknowledged HTTP edit after its typed Page is disposed", async () => {
  const j = await journey();
  let held: ReturnType<typeof gate> | undefined;
  try {
    await j.start();
    held = j.holdWrite();
    const writing = j.cells().at(["flows", terminalA]).stage(410, { label: "Departing airflow" });
    await held.entered.promise;
    j.m.dispose();
    const retired = structuredClone(j.m.owner()!.doc);
    held.release.resolve();
    await writing;
    expect(j.m.owner()!.doc, "B06: a retired pane cannot receive a late Work completion").toEqual(
      retired,
    );
    const replacement = j.mount();
    await vi.waitFor(() => expect(replacement.owner()?.ready).toBe(true));
    expect(
      replacement.owner()!.doc.flows[terminalA].edit.value,
      "H03: the host acknowledgement stays durable for a new inspection",
    ).toEqual(410);
  } finally {
    held?.release.resolve();
    await j.close();
  }
}, 60_000);

test("JW2 receive Pea proposals, accept and deny individual cells without changing stored facts", async () => {
  const j = await journey();
  try {
    await j.start();
    const by: Caller = { kind: "pea", context: "jw", thread: "jw-proposals" };
    const stored = structuredClone(valueOf(j.m.value()).calcSnapshot);
    expect(
      stored.nodes.length,
      "H20: proposal journey starts with actual recorded native facts",
    ).toBeGreaterThan(0);
    const revision = j.m.owner()!.handle!.revision;
    const proposal = await j.write(
      j.key(),
      {
        kind: "apply",
        expectedRevision: revision,
        press: crypto.randomUUID(),
        label: "Propose two flows",
        patches: [
          { path: ["flows", terminalA], value: { edit: { value: 250 } } },
          { path: ["flows", terminalB], value: { edit: { value: 350 } } },
        ],
      },
      by,
    );
    expect(
      proposal,
      `H20: typed proposals are acknowledged: ${JSON.stringify(proposal)}`,
    ).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(j.m.owner()!.handle!.revision).toBeGreaterThan(revision));
    await j.ready();
    const b = structuredClone(j.m.owner()!.doc.flows[terminalB]);
    expect(j.m.owner()!.doc.flows[terminalA].edit.by, "H20: proposed authorship is Pea").toBe(
      "pea",
    );
    expect(
      await j.cells().at(["flows", terminalA]).accept({ label: "Take A proposal" }),
      "H20: human takes only A",
    ).toBeNull();
    await j.ready();
    expect(j.m.owner()!.doc.flows[terminalA].edit.by).toBe("human");
    expect(j.m.owner()!.doc.flows[terminalB], "H20: unrelated proposal is intact").toEqual(b);
    expect(
      await j.cells().at(["flows", terminalB]).deny({ label: "Deny B proposal" }),
      "H20: deny removes only pending B",
    ).toBeNull();
    await j.ready();
    expect(
      j.m.owner()!.doc.flows[terminalB]?.edit,
      "H20: deny clears the proposed edit",
    ).toBeNull();
    expect(
      valueOf(j.m.value()).calcSnapshot,
      "H20: stored native facts survive proposal transitions",
    ).toEqual(stored);
    expect(j.m.owner()!.doc.flows[terminalA].edit.value).toEqual(250);
  } finally {
    await j.close();
  }
}, 60_000);

test("JM H27 interleave a second writer, refuse the original undo and keep its named history", async () => {
  const j = await journey();
  try {
    await j.start();
    expect(
      await j.cells().at(["flows", terminalA]).stage(240, { label: "Set terminal airflow" }),
    ).toBeNull();
    await j.ready();
    await vi.waitFor(() => expect(j.m.timeline()?.undo).toBeTruthy());
    const step = j.m.timeline()!.undo!;
    expect(await j.m.stepTimeline("undo"), "H07: host Timeline undoes the offered edit").toBeNull();
    await j.ready();
    expect(await j.m.stepTimeline("redo"), "H07: host Timeline redoes the offered edit").toBeNull();
    await j.ready();
    const result = await j.write(j.key(), {
      kind: "apply",
      expectedRevision: j.m.owner()!.handle!.revision,
      press: crypto.randomUUID(),
      label: "Another designer changes airflow",
      patches: [{ path: ["flows", terminalA, "edit"], value: { value: 500 } }],
    });
    expect(result).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(j.m.owner()!.doc.flows[terminalA].edit.value).toEqual(500));
    await j.ready();
    const before = structuredClone(j.m.owner()!.doc),
      revision = j.m.owner()!.handle!.revision;
    const undo = await j.host.workspace.step([j.key()], "human", "undo", step, async () => []);
    expect(undo, "H27: a changed affected path refuses its original inverse").toMatchObject({
      ok: false,
    });
    expect(j.m.owner()!.doc, "H27: conflicting undo changes no path").toEqual(before);
    expect(j.m.owner()!.handle!.revision, "H27: no inverse retry writes a new revision").toBe(
      revision,
    );
    expect(
      j.m
        .timeline()!
        .rows.some(
          (entry) =>
            "work" in entry &&
            entry.kind === "edit" &&
            entry.revision === ("revision" in step ? step.revision : -1),
        ),
      "H27: the named entry survives refusal",
    ).toBe(true);
  } finally {
    await j.close();
  }
}, 60_000);

test("JM H01/H13 hide one document, inspect another and reopen the first named Work history", async () => {
  const j = await journey();
  try {
    await j.start();
    expect(
      await j.cells().at(["flows", terminalA]).stage(240, { label: "Terminal A design airflow" }),
    ).toBeNull();
    await j.ready();
    const firstKey = j.m.owner()!.scope.key;
    j.m.release();
    const otherPath = path.replace("Chadds", "Other") as typeof path;
    const otherRef = { ...ref, openId: "other-model" };
    const other = j.mount(false, {
      target: {
        kind: "document",
        ref: otherRef,
        key: fixtureDocumentKey(otherPath),
        fence: fixtureFence(otherRef),
      },
      work: { address: otherPath, open: otherRef },
    });
    await vi.waitFor(() => expect(other.owner()?.absent).toBe(true));
    expect(other.owner()!.scope.key, "H01: a second document acquires its own Work").not.toEqual(
      firstKey,
    );
    expect(
      j.m.owner()!.scope.key,
      "H01: a hidden Place cannot acquire the active document's Work",
    ).toEqual(firstKey);
    other.dispose();
    const reopened = j.mount();
    await vi.waitFor(() => expect(reopened.owner()?.ready).toBe(true));
    expect(reopened.owner()!.scope.key).toEqual(firstKey);
    expect(reopened.owner()!.doc.flows[terminalA].edit.value).toEqual(240);
    await vi.waitFor(() =>
      expect(
        JSON.stringify(reopened.timeline()),
        "H13: cold reopening retains the human action label",
      ).toContain("Terminal A design airflow"),
    );
  } finally {
    await j.close();
  }
}, 60_000);

test("JM H12 leave a Page with drawn cells, inspect it, and refuse both old edits and native planning", async () => {
  const j = await journey();
  try {
    await j.start();
    const cell = j.cells().at(["flows", terminalA]),
      before = structuredClone(j.m.owner()!.doc);
    const receipts = (await j.journal.list()).length;
    j.depart();
    expect(valueOf(j.m.value()), "H12: departure preserves inspection").toBeDefined();
    expect(
      await cell.stage(700, { label: "Late airflow" }),
      "H12: captured cell cannot write after departure",
    ).toMatchObject({ code: "refused" });
    await expect(
      planned(j.m.verb("losses")).plan(),
      "H12: departure cannot acquire a new native plan",
    ).rejects.toThrow("Place");
    expect(j.m.owner()!.doc).toEqual(before);
    expect((await j.journal.list()).length, "H12: neither path submits a native action").toBe(
      receipts,
    );
  } finally {
    await j.close();
  }
}, 60_000);

test("JM H30 refuse a stale drawn edit and retain its original intent across refresh", async () => {
  const j = await journey();
  try {
    await j.start();
    const old = j.cells().at(["flows", terminalA]);
    expect(
      await j.cells().at(["flows", terminalB]).stage(300, { label: "Newer sibling edit" }),
    ).toBeNull();
    await j.ready();
    const before = structuredClone(j.m.owner()!.doc);
    expect(await old.stage(731, { label: "Keep my original airflow" })).toMatchObject({
      code: "refused",
    });
    await j.ready();
    expect(j.m.owner()!.doc, "H30: stale intent never recomputes on newer Work").toEqual(before);
    expect(
      JSON.stringify(j.m.pendingEdits()),
      "H30: rejected input remains inspectable until explicit discard",
    ).toContain("Keep my original airflow");
  } finally {
    await j.close();
  }
}, 60_000);

test("JZ C121/C090 drawn authority rejects copied, foreign and old bases without recompute or retry", async () => {
  const j = await journey();
  try {
    await j.start();
    const drawn = j.cells(),
      old = drawn.basis!;
    expect(j.m.current(old)).toBe(true);
    expect(j.m.current({ ...old } as typeof old)).toBe(false);
    const replacement = j.mount();
    await vi.waitFor(() => expect(replacement.owner()?.ready).toBe(true));
    expect(replacement.current(old)).toBe(false);
    expect(await drawn.at(["flows", terminalA]).stage(200)).toBeNull();
    await j.ready();
    const before = structuredClone(j.m.owner()!.doc),
      count = j.writes.length;
    const edit = 731;
    expect(
      await drawn.patch([{ path: ["flows", terminalA, "edit"], value: { value: edit } }], {
        label: "Original refused airflow",
      }),
    ).toMatchObject({ code: "refused" });
    expect(j.m.current(old)).toBe(false);
    const intent = j.m.pendingEdits().find((i) => i.label === "Original refused airflow")!;
    expect(intent.input.expectedRevision).toBe(old.workRevision);
    expect(intent.input.patches).toEqual([
      { path: ["flows", terminalA, "edit"], value: { value: edit } },
    ]);
    expect(Object.isFrozen(intent.input.patches)).toBe(true);
    expect(
      await drawn.patch(intent.input.patches, { label: "Retry original refused airflow" }),
    ).toMatchObject({ code: "refused" });
    expect(j.writes).toHaveLength(count);
    expect(j.m.owner()!.doc).toEqual(before);
    j.m.discardIntent(intent.id);
    expect(j.m.pendingEdits().some((i) => i.id === intent.id)).toBe(false);
    expect(await j.cells().at(["flows", terminalA]).stage(201)).toBeNull();
  } finally {
    await j.close();
  }
}, 60_000);

test("JZ C122 delayed mounted submit retains its revision after a newer edit", async () => {
  const j = await journey();
  let held: ReturnType<typeof gate> | undefined;
  try {
    await j.start();
    const revision = j.m.owner()!.handle!.revision;
    held = j.holdBeforeWrite();
    const pending = j.cells().at(["flows", terminalA]).stage(200);
    await held.entered.promise;
    expect(await j.cells().at(["flows", terminalA]).stage(500)).toBeNull();
    await j.ready();
    held.release.resolve();
    expect(await pending).toMatchObject({ code: "refused" });
    expect(j.writes.slice(-2).map((w) => w.expectedRevision)).toEqual([revision, revision]);
    expect(j.m.owner()!.doc.flows[terminalA].edit.value).toEqual(500);
    expect(j.m.pendingEdits().at(-1)!.input.patches).toEqual([
      { path: ["flows", terminalA, "edit"], value: { value: 200 } },
    ]);
  } finally {
    held?.release.resolve();
    await j.close();
  }
}, 60_000);

test.each(["ack-first", "stream-first"])(
  "JZ C086 %s delivery and pending departure recover durable Work",
  async (order) => {
    const j = await journey();
    let held: ReturnType<typeof gate> | undefined;
    try {
      await j.start();
      if (order === "ack-first") j.holdStream();
      else held = j.holdWrite();
      const pending = j.cells().at(["flows", terminalA]).stage(210);
      if (held) {
        await held.entered.promise;
        await vi.waitFor(() => expect(j.m.owner()!.doc.flows[terminalA].edit.value).toEqual(210));
        held.release.resolve();
      }
      expect(await pending).toBeNull();
      expect(j.m.owner()!.doc.flows[terminalA].edit.value).toEqual(210);
      j.flushStream();
      await j.ready();
      held = j.holdBeforeWrite();
      const departing = j.cells().at(["flows", terminalA]).stage(310);
      await held.entered.promise;
      j.m.dispose();
      const retired = structuredClone(j.m.owner()!.doc);
      held.release.resolve();
      expect(await departing).toBeNull();
      expect(j.m.owner()!.doc).toEqual(retired);
      const reopened = j.mount();
      await vi.waitFor(() =>
        expect(reopened.owner()?.doc.flows[terminalA]?.edit.value).toEqual(310),
      );
    } finally {
      held?.release.resolve();
      j.flushStream();
      await j.close();
    }
  },
  60_000,
);

test("JZ C718/C675/C676/C730 atomic press, Timeline undo, root addressing and locked deletion", async () => {
  const j = await journey();
  try {
    await j.start();
    const original = structuredClone(j.m.owner()!.doc);
    expect(
      await j.cells().patch(
        [terminalA, terminalB].map((id) => ({
          path: ["flows", id, "edit"],
          value: { value: 240 },
        })),
        { label: "Both terminals" },
      ),
    ).toBeNull();
    await j.ready();
    await vi.waitFor(() => expect(j.m.timeline()?.undo?.label).toBe("Both terminals"));
    expect(j.writes.at(-1)!.patches).toHaveLength(2);
    expect(await j.m.stepTimeline("undo")).toBeNull();
    await j.ready();
    expect(j.m.owner()!.doc).toEqual(original);
    expect(
      await j.cells().patch(
        [terminalA, terminalB].map((id) => ({
          path: ["flows", id],
          value: { edit: { value: 250 } },
        })),
      ),
    ).toBeNull();
    await j.ready();
    const before = structuredClone(j.m.owner()!.doc),
      steps = j.m.timeline()!.rows.length;
    for (const [id, action] of [
      [terminalA, "clear"],
      [terminalB, "clear"],
      [terminalA, "delete"],
    ] as const) {
      expect(
        await j
          .cells()
          .at(["flows", id])
          [action]({ label: `${action} ${id}` }),
      ).toBeNull();
      await j.ready();
    }
    expect(j.m.owner()!.doc.flows[terminalA]).toBeUndefined();
    expect(j.m.timeline()!.rows).toHaveLength(steps + 3);
    for (let i = 0; i < 3; i++) {
      expect(await j.m.stepTimeline("undo")).toBeNull();
      await j.ready();
    }
    expect(j.m.owner()!.doc).toEqual(before);
    expect(
      await j
        .cells()
        .at(["writeIntent"])
        .stage({ walk: { unitId: 1, portIndex: 0 } }),
    ).toBeNull();
    await j.ready();
    const rootBefore = structuredClone(j.m.owner()!.doc),
      rootSteps = j.m.timeline()!.rows.length;
    expect(() => j.cells().at(["foreignRoot"])).toThrow("No owning Work");
    expect(await j.cells().at(["writeIntent"]).clear()).toBeNull();
    await j.ready();
    expect(await j.cells().at(["writeIntent"]).delete()).toBeNull();
    await j.ready();
    expect(j.m.owner()!.doc.writeIntent).toEqual({});
    expect(j.m.timeline()!.rows).toHaveLength(rootSteps + 2);
    for (let i = 0; i < 2; i++) {
      expect(await j.m.stepTimeline("undo")).toBeNull();
      await j.ready();
    }
    expect(j.m.owner()!.doc).toEqual(rootBefore);
    const locked = j.cells().at(["flows", terminalA], undefined, { readOnly: true });
    const writes = j.writes.length;
    expect(await locked.delete()).toMatchObject({ code: "read-only" });
    expect(await locked.clear()).toMatchObject({ code: "read-only" });
    expect(j.writes).toHaveLength(writes);
    expect(j.m.owner()!.doc).toEqual(rootBefore);
  } finally {
    await j.close();
  }
}, 60_000);

// A command read cannot publish into a Page generation that did not invoke it.
test("JZ direct query drops a retired Page reply after A-B-A and discloses the refusal", async () => {
  // A verb whose handle reads: the findings list, through the same door as every command.
  const module = {
    ...fans,
    spec: {
      ...fans.spec,
      band: [...fans.spec.band, "audit"],
      verbs: { ...fans.spec.verbs, audit: { handle: handle("findings.list"), label: "Read fan" } },
    },
  };
  const j = await journey(module);
  try {
    await j.start();
    j.answer("findings.list", { findings: [] });
    const pageA = j.m.page.read().fan,
      tokenA = j.m.workBasis()!;
    const held = j.holdSubmit();
    const pending = direct(j.m.verb("audit"))
      .run({})
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    await held.entered.promise;
    j.m.page.subject({ kind: "ids", ids: [] });
    j.m.page.subject(pageA);
    expect(j.m.current(tokenA), "A-B-A retires the original generation").toBe(false);
    held.release.resolve();
    const outcome = await pending;
    expect(outcome, "A retired Page's read never answers as a success").toHaveProperty(
      "error",
      expect.any(Error),
    );
    expect(j.m.verb("audit").failure, "The waiting user sees why their read did not land").toMatch(
      /earlier Page/,
    );
    expect(j.writes).toHaveLength(0);
    await expect(
      direct(j.m.verb("audit")).run({}),
      "A fresh invocation answers normally",
    ).resolves.toBeDefined();
    expect(j.m.verb("audit").failure).toBeNull();
  } finally {
    await j.close();
  }
}, 60_000);

test("JZ raw Work patch paths and ambiguous operation fields refuse atomically at HTTP", async () => {
  const j = await journey();
  try {
    await j.start();
    const before = structuredClone(j.m.owner()!.doc),
      revision = j.m.owner()!.handle!.revision;
    const patches = [
      { path: ["flows", terminalA], op: "delete", value: { edit: { value: 220 } } },
      { path: ["missing"], value: {} },
      { path: ["flows", terminalA, "missing"], value: 2 },
      { path: ["flows", "__proto__"] },
      { path: ["flows", "constructor"] },
      { path: ["flows"], value: 2 },
      { path: ["flows", terminalA, "edit"], value: { value: { cfm: "wrong" } } },
      { path: ["writeIntent", "edit"], value: { value: "wrong" } },
    ];
    const outcomes: Array<{ patch: unknown; accepted: boolean }> = [];
    for (const patch of patches) {
      const response = await j.request(
        peRouteUrl("work.apply", routeInput(j.key().route, j.key())),
        {
          kind: "apply",
          expectedRevision: j.m.owner()!.handle!.revision,
          press: crypto.randomUUID(),
          patches: [patch],
        },
      );
      const outcome = await response.json();
      outcomes.push({ patch, accepted: response.ok && outcome.ok === true });
    }
    expect(
      outcomes.filter((row) => row.accepted),
      "No ambiguous, unsafe or ill-typed path is admitted",
    ).toEqual([]);
    await j.ready();
    expect(j.m.owner()!.doc).toEqual(before);
    expect(j.m.owner()!.handle!.revision).toBe(revision);
    expect(await j.cells().at(["flows", terminalA]).stage(240)).toBeNull();
    await j.ready();
    expect(j.m.owner()!.doc.flows[terminalA].edit.value).toEqual(240);
  } finally {
    await j.close();
  }
}, 60_000);

test("JZ a null Place target refuses Work before dispatch but still permits client Page moves", async () => {
  const j = await journey();
  try {
    await j.start();
    const unbound = j.mount(false, {
      target: null,
      address: testAddress({ target: fixtureDocumentKey(path) }),
    });
    await vi.waitFor(() => expect(unbound.owner()?.ready).toBe(true));
    expect(unbound.owner()!.scope.key).toEqual(j.key());
    expect(
      unbound.value().state === "ready",
      "A targetless Page cannot borrow document Value authority",
    ).toBe(false);
    const before = structuredClone(unbound.owner()!.doc),
      revision = unbound.owner()!.handle!.revision;
    const count = j.writes.length;
    // The read is value-less, so the shell draws its line and no body: there is no cell to stage through.
    // The refused stage over a held value keeps its witness in rooms.test.tsx ("Unsafe").
    let drew = false;
    unbound.draw("calc-inputs", () => {
      drew = true;
      return null;
    });
    expect(drew, "No target means no body, so no write authority").toBe(false);
    expect(j.writes).toHaveLength(count);
    expect(unbound.owner()!.doc).toEqual(before);
    expect(unbound.owner()!.handle!.revision).toBe(revision);
    unbound.page.query({ calcPath: "inspection-only" });
    expect(unbound.page.read().calcPath).toBe("inspection-only");
  } finally {
    await j.close();
  }
}, 60_000);

test("JZ released reads resume once after custody returns through an unchanged address", async () => {
  const j = await journey();
  const tasks = new Set<Promise<unknown>>(),
    listeners = new Set<() => void>();
  let current = true,
    reads = 0;
  const source: UseSource = {
    kind: "use",
    open(ctx, deliver) {
      const generation = ++reads;
      const task = j.host
        .send(generation, (ctx.args as { fan: string[] }).fan, undefined, `lease-${generation}`)
        .then((value) => {
          if (!ctx.signal.aborted) deliver({ kind: "complete", value, revision: generation });
        });
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
      return () => {};
    },
  };
  try {
    await j.start();
    const m = j.mount(
      false,
      {
        custody: { current: () => current },
        address: withTestHistory({
          read: () => new URLSearchParams(),
          write() {},
          subscribe(notify) {
            listeners.add(notify);
            return () => {
              listeners.delete(notify);
            };
          },
        }),
      },
      { sources: { "fans.calc": source } },
    );
    await Promise.allSettled([...tasks]);
    expect(m.value().state === "ready").toBe(true);
    const initial = reads,
      retained = valueOf(m.value());
    expect(initial).toBeGreaterThan(0);
    m.release();
    current = false;
    const stop = m.subscribe(() => {});
    expect(reads, "A hidden Place cannot acquire another native read").toBe(initial);
    expect(valueOf(m.value())).toEqual(retained);
    current = true;
    listeners.forEach((notify) => notify());
    await vi.waitFor(() =>
      expect(reads, "Address notification resumes each declared read once").toBe(initial * 2),
    );
    await Promise.allSettled([...tasks]);
    expect(m.value().state === "ready").toBe(true);
    listeners.forEach((notify) => notify());
    expect(reads, "An equal current address cannot duplicate the subscription").toBe(initial * 2);
    stop();
  } finally {
    await Promise.allSettled(tasks);
    await j.close();
  }
}, 60_000);

test.each(["accepted", "refused"] as const)(
  "JZ audit member switch keeps a late %s Work outcome out of the replacement",
  async (outcome) => {
    const { z } = await import("zod");
    const { route } = await import("@pe/web-kernel/route/typed-route");
    const { localField } = await import("@pe/agent-contracts/route");
    const j = await journey();
    let held: ReturnType<typeof gate> | undefined;
    try {
      const module = route({
        key: "fans",
        name: "Member Work",
        focus: null,
        directory: fans.spec.directory,
        fields: { member: localField(z.string(), "a", "query", "push") },
        edits: {
          ...fans.spec.edits!,
          owners: {},
          value: undefined,
          seed: () => fans.spec.edits!.work.schema.parse({}),
          key: (page) => page.member,
        },
        panes: {
          main: {
            title: "Member",
            purpose: "Edit one member Work",
            body: "scroll",
            draw: () => scrollBody(null),
          },
        },
        layout: { kind: "pane", id: "main" },
      });
      const m = j.mount(false, {}, {}, module);
      await vi.waitFor(() => expect(m.owner()?.absent).toBe(true));
      await seedMountedWork(m, j.host.workspace);
      await vi.waitFor(() => expect(m.owner()?.ready).toBe(true));
      const keyA = m.owner()!.handle!.key,
        revisionA = m.owner()!.handle!.revision;
      const inspectorA = j.mount(true, {}, {}, module);
      await vi.waitFor(() => expect(inspectorA.owner()?.ready).toBe(true));
      const cells = () =>
        m.draw("main", (ctx) => ctx.cells) as DrawContext<any, any, any, any>["cells"];
      held = j.holdBeforeWrite();
      const pending = cells()
        .at(["flows", terminalA])
        .stage(210, { label: "Member A delayed edit" });
      await held.entered.promise;
      m.page.query({ member: "b" });
      await vi.waitFor(() => expect(m.owner()?.absent).toBe(true));
      await seedMountedWork(m, j.host.workspace);
      await vi.waitFor(() => expect(m.owner()?.ready).toBe(true));
      expect(
        await cells().at(["flows", terminalA]).stage(520, { label: "Member B edit" }),
      ).toBeNull();
      const before = structuredClone(m.owner()!.doc),
        handle = m.owner()!.handle!;
      if (outcome === "refused")
        expect(
          await j.write(keyA, {
            kind: "apply",
            expectedRevision: revisionA,
            press: crypto.randomUUID(),
            patches: [{ path: ["flows", terminalA, "edit"], value: { value: 700 } }],
          }),
        ).toMatchObject({ ok: true });
      held.release.resolve();
      const result = await pending;
      if (outcome === "accepted") expect(result).toBeNull();
      else expect(result).toMatchObject({ code: "refused" });
      expect(m.owner()!.doc, "The replacement never receives the old member's delta").toEqual(
        before,
      );
      expect(m.owner()!.handle).toEqual(handle);
      expect(m.problem()).toBeNull();
      expect(m.pendingEdits().some((intent) => intent.label === "Member A delayed edit")).toBe(
        false,
      );
      await vi.waitFor(() =>
        expect(inspectorA.owner()!.doc.flows[terminalA].edit.value).toEqual(
          outcome === "accepted" ? 210 : 700,
        ),
      );
    } finally {
      held?.release.resolve();
      await j.close();
    }
  },
  60_000,
);

test("JZ audit a read refuses malformed HTTP Value data and recovers without exposing it", async () => {
  const { route } = await import("@pe/web-kernel/route/typed-route");
  const j = await journey(),
    tasks = new Set<Promise<unknown>>();
  let opened = 0,
    corrupt = true;
  const read = { ...fans.spec.core! };
  const module = route({
    ...fans.spec,
    edits: undefined,
    verbs: {},
    band: [],
    subject: undefined,
    reads: {},
    core: read,
    panes: {
      main: {
        title: "Explicit Fan read",
        purpose: "Inspect a demanded Value",
        read,
        body: "scroll",
        draw: () => scrollBody(null),
      },
    },
    layout: { kind: "pane", id: "main" },
  });
  const source: UseSource = {
    kind: "use",
    open(ctx, deliver) {
      const id = ++opened;
      const task = j.host
        .send(id, (ctx.args as { fan: string[] }).fan, undefined, `explicit-${id}`)
        .then((packet) => {
          const wire = structuredClone(packet);
          if (corrupt) (wire.value as { data: unknown }).data = 12;
          if (!ctx.signal.aborted) deliver({ kind: "complete", value: wire, revision: id });
        });
      tasks.add(task);
      void task.finally(() => tasks.delete(task));
      return () => {};
    },
  };
  try {
    const m = j.mount(false, {}, { sources: { "fans.calc": source } }, module);
    await Promise.allSettled([...tasks]);
    expect(opened).toBe(1);
    expect(m.value().state === "ready").toBe(false);
    expect(valueOf(m.value()), "Malformed wire data is never drawn").toBeUndefined();
    const failed = m.value();
    if (failed.state === "ready") throw Error("Malformed Value became current");
    expect(refusalOf(failed)).toMatch(/reading|contract|unavailable/i);
    expect(refusalOf(failed)).not.toMatch(/ZodError|invalid_type|expected.*object/i);
    corrupt = false;
    m.refresh(read);
    await Promise.allSettled([...tasks]);
    expect(m.value().state === "ready").toBe(true);
    const before = valueOf(m.value());
    corrupt = true;
    m.refresh(read);
    await Promise.allSettled([...tasks]);
    expect(m.value().state === "ready").toBe(false);
    expect(valueOf(m.value()), "A malformed replacement retains the last decoded Value").toEqual(
      before,
    );
    corrupt = false;
    m.refresh(read);
    await Promise.allSettled([...tasks]);
    expect(m.value().state === "ready").toBe(true);
  } finally {
    await Promise.allSettled(tasks);
    await j.close();
  }
}, 60_000);

test("JZ audit validation readiness and per-action busy admission prevent dispatch", async () => {
  const module = {
    ...fans,
    spec: {
      ...fans.spec,
      band: [...fans.spec.band, "audit"],
      verbs: { ...fans.spec.verbs, audit: { handle: handle("findings.list"), label: "Read fan" } },
    },
  };
  const j = await journey(module);
  const calls = () => j.submits.filter((key) => key === "findings.list").length;
  try {
    await j.ready();
    expect(j.writes).toHaveLength(0);
    expect(
      j.m.verb("audit").refusal,
      "A verb that carries the Work handle refuses before the Work exists",
    ).toBe("Work begins with the first edit");
    await expect(direct(j.m.verb("audit")).run({})).rejects.toThrow(
      "Work begins with the first edit",
    );
    expect(calls(), "A refused press dispatches nothing").toBe(0);
    await j.start();
    j.answer("findings.list", { findings: [] });
    const held = j.holdSubmit();
    const first = direct(j.m.verb("audit")).run({});
    await held.entered.promise;
    const duplicate = direct(j.m.verb("audit"))
      .run({})
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    held.release.resolve();
    await first;
    expect(await duplicate).toHaveProperty(
      "error",
      expect.objectContaining({ message: "Action already pending" }),
    );
    expect(calls()).toBe(1);
    expect(j.m.verb("audit").pending).toBe(false);
    await direct(j.m.verb("audit")).run({});
    expect(calls()).toBe(2);
    expect(j.writes).toHaveLength(0);
  } finally {
    await j.close();
  }
}, 60_000);

// Ruling 2026-11-10 (no cross-route write): /fans held /ducts' assumptions as a foreign-owner cell;
// it no longer does. The foreign-owner seam lives on through /ducts' own `owners.fans`.
test("JZ cut /fans has no foreign /ducts cell: staging one refuses and /ducts Work is untouched", async () => {
  const { JOIN_KEY } = await import("@pe/ducts-domain/calc/inputs");
  const j = await journey();
  try {
    await j.start();
    const cells = j.cells(),
      key = JOIN_KEY(["10:1", "30:1"]),
      local = j.m.owner()!.handle;
    expect(j.m.owner("duct-systems")).toBeUndefined();
    expect(() => cells.at(["assumptions", key], "duct-systems")).toThrow(
      "No owning Work for assumptions",
    );
    await j.settle();
    expect(j.m.owner()!.handle).toEqual(local);
  } finally {
    await j.close();
  }
}, 60_000);

test("JZ cut two Places retain independent Page pose selection Value and inactive URL custody", async () => {
  const j = await journey();
  let active = "a";
  function place(id: string, target: string) {
    const address = testAddress({ target });
    return {
      address,
      m: j.mount(false, { address, custody: { current: () => active === id } }),
    };
  }
  try {
    const a = place("a", "one");
    await j.settle();
    a.m.page.pose({ contextRadiusFt: 11 });
    a.m.page.select([{ kind: "focus", id: "audit:a" }]);
    await j.settle();
    const beforeA = a.m.page.read(),
      valueA = valueOf(a.m.value());
    expect(valueA).toBeDefined();
    a.m.release();
    active = "b";
    const b = place("b", "two");
    await j.settle();
    b.m.page.pose({ contextRadiusFt: 22 });
    b.m.page.select([{ kind: "focus", id: "audit:b" }]);
    await j.settle();
    const beforeB = b.m.page.read();
    expect(a.address.read().get("target")).toBe("one");
    expect(b.address.read().get("target")).toBe("two");
    expect(() => a.m.page.pose({ contextRadiusFt: 99 })).toThrow();
    expect(a.m.page.read()).toEqual(beforeA);
    expect(b.m.page.read()).toEqual(beforeB);
    expect(valueOf(a.m.value())).toEqual(valueA);
    active = "a";
    const resumed = a.m.subscribe(() => {});
    await j.settle();
    expect(a.m.page.read()).toEqual(beforeA);
    expect(b.m.page.read()).toEqual(beforeB);
    expect(a.m.value().state === "ready").toBe(true);
    resumed();
  } finally {
    await j.close();
  }
}, 60_000);

// D17 (fans-reds H1, implementor ruling 2026-11-13): a pick on a drawing the Work has moved past is
// never rebuilt. It is refused where the person can see it, its input stays retained, and the
// redrawn cell takes the same pick. This holds when the move is the mount's own edit, whether or
// not that edit's reply has landed. Rejected: an own-press rebuild (docs/features/routes/LEDGER.md).
const picks = (j: Awaited<ReturnType<typeof journey>>) =>
  j.writes.filter((w) => w.kind === "apply" && w.patches.some((p) => p.path[0] === "writeIntent"));
const hostWork = async (j: Awaited<ReturnType<typeof journey>>) =>
  (await j.host.workspace.read(j.key(), "fans"))!;
const scope = { walk: { unitId: 1, portIndex: 0 } };
// The retained input itself, not only its label: an empty or wrong payload must fail.
const keptPick = (j: Awaited<ReturnType<typeof journey>>) =>
  j.m
    .pendingEdits()
    .find((e) => e.label === "Write scope")
    ?.input.patches.filter((p) => p.path[0] === "writeIntent");
const sentPick = (j: Awaited<ReturnType<typeof journey>>) =>
  picks(j)
    .at(-1)
    ?.patches.filter((p) => p.path[0] === "writeIntent");

test.each(["stream held", "stream free"])(
  "D17 a pick behind the mount's own unacknowledged edit, %s: refused, input retained, and the redrawn cell takes it",
  async (stream) => {
    const j = await journey();
    let held: ReturnType<typeof gate> | undefined;
    try {
      await j.start();
      if (stream === "stream held") j.holdStream();
      held = j.holdWrite();
      const cells = j.cells();
      const edit = cells.at(["flows", terminalA]).stage(240, { label: "Terminal A airflow" });
      const pick = cells.at(["writeIntent"]).stage(scope, { label: "Write scope" });
      await held.entered.promise;
      held.release.resolve();
      expect(await edit).toBeNull();
      expect(await pick).toMatchObject({ code: "refused" });
      expect(j.m.pendingEdits()).toEqual([
        expect.objectContaining({ label: "Write scope", status: "refused" }),
      ]);
      const kept = keptPick(j);
      expect(JSON.stringify(kept)).toContain(JSON.stringify(scope));
      expect((await hostWork(j)).doc).not.toHaveProperty("writeIntent.edit");
      expect(picks(j).length, "the refused pick is never sent again").toBeLessThanOrEqual(1);
      const sent = picks(j).length;
      j.flushStream();
      await j.ready();
      // Still not applied after the page followed: only a press on the redrawn cell applies it.
      expect((await hostWork(j)).doc).not.toHaveProperty("writeIntent.edit");
      expect(picks(j)).toHaveLength(sent);
      expect(await j.cells().at(["writeIntent"]).stage(scope, { label: "Write scope" })).toBeNull();
      expect((await hostWork(j)).doc).toHaveProperty("writeIntent.edit.value", scope);
      expect(picks(j)).toHaveLength(sent + 1);
      expect(sentPick(j), "the retained input is the pick the redrawn press sends").toEqual(kept);
    } finally {
      held?.release.resolve();
      j.flushStream();
      await j.close();
    }
  },
  60_000,
);

test("D17 a pick after the mount's own edit has landed, on the drawing made before it: refused, input retained, and the redrawn cell takes it", async () => {
  const j = await journey();
  try {
    await j.start();
    const cells = j.cells(),
      revision = j.m.owner()!.handle!.revision;
    expect(
      await cells.at(["flows", terminalA]).stage(240, { label: "Terminal A airflow" }),
    ).toBeNull();
    await vi.waitFor(async () => expect((await hostWork(j)).revision).toBe(revision + 1));
    expect(await cells.at(["writeIntent"]).stage(scope, { label: "Write scope" })).toMatchObject({
      code: "refused",
      message: "Stale accepted Work basis",
    });
    expect(picks(j), "never sent").toHaveLength(0);
    expect(j.m.pendingEdits()).toEqual([
      expect.objectContaining({ label: "Write scope", status: "refused" }),
    ]);
    const kept = keptPick(j);
    expect(JSON.stringify(kept)).toContain(JSON.stringify(scope));
    expect((await hostWork(j)).doc).not.toHaveProperty("writeIntent.edit");
    await j.ready();
    expect(await j.cells().at(["writeIntent"]).stage(scope, { label: "Write scope" })).toBeNull();
    expect((await hostWork(j)).doc).toHaveProperty("writeIntent.edit.value", scope);
    expect(sentPick(j), "the retained input is the pick the redrawn press sends").toEqual(kept);
  } finally {
    await j.close();
  }
}, 60_000);
