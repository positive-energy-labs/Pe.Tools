import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Effect, Layer } from "effect";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { BridgeError } from "@pe/host-internal/bridge";
import { CatalogCommand } from "@pe/host-internal/catalog-command-context";
import {
  actionReceiptSchema,
  capabilityActOutcomeSchema,
  defaultCapabilityIcon,
  discoveryMachine,
  type Capability,
  type ScriptMode,
} from "@pe/agent-contracts";
import { memoryLanding } from "@pe/runtime";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { machineFixture } from "../../../packages/agent-contracts/tests/machine-fixture.ts";
import { peDo } from "../../../packages/mcps/src/pea/capability-tools.ts";
import type { AdmissionContext } from "../../../packages/mcps/src/shared/admission.ts";
import { fakeRuntimeHost } from "../../../packages/mcps/tests/runtime-host-fixture.ts";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { createShellState } from "../src/shell-state.ts";
import { createPeRoutes } from "../src/pe-routes.ts";
import type { CapabilityActPorts } from "../src/capability-act.ts";
import { createPagesHandler } from "../src/pages-route.ts";
import { reveal } from "@pe/host-contracts/credential-read";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { scriptSourceBundleRevision } from "@pe/host-contracts/script-revision";
import { callerOf, mintPageDoor, originOf } from "../src/control.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { markDispatched, recordNativeTerminal } from "../src/action-dispatch.ts";
import { nativeReceiptArgs } from "../src/native-receipts.ts";
import { SdkDriver } from "../src/sdk-session.ts";
import { actAs, human, pea } from "./callers.ts";
import {
  callRouteOver,
  detachedBridge,
  journalAt,
  sessionView,
  testHostInputs,
} from "./effect-test.ts";
import { originalProcess, sdkEnvelope, sdkSessions } from "./native-receipt-fixture.ts";
import { serveRoutes } from "./real-server.ts";

const { dispatch, recoverEarly } = vi.hoisted(() => ({
  dispatch: vi.fn(),
  recoverEarly: vi.fn(async () => undefined),
}));
vi.mock("../../../packages/mcps/src/shared/admission.ts", async (original) => ({
  ...(await original<object>()),
  runCapability: dispatch,
  resolveDocumentScope: async (documentKey: string, scope: { bridgeSessionId?: string }) => ({
    documentKey,
    documentFence: fence,
    bridgeSessionId: scope.bridgeSessionId,
  }),
}));
vi.mock("../../../packages/mcps/src/shared/action-client.ts", async (original) => ({
  ...(await original<object>()),
  recoverAction: recoverEarly,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  dispatch.mockReset();
  recoverEarly.mockClear();
});

const keys = {
  op: "op:revit.context.summary",
  script: "script:@demo/Run.cs",
  page: "page:@pages/todo",
  projectPage: "page:@project-pod/pages/report",
  tool: "route:settings.open",
  revit: "revit:ID_LINE",
} as const;
const openIdentity = (shell: ReturnType<typeof createShellState>) => ({
  requestId: randomUUID(),
  ...shell.issuePlaceTicket(),
});
const key = fixtureDocumentKey("opening");
const fence = fixtureFence({ incarnationId: "S1", openId: "A" });
const target = { kind: "document" as const, key, fence, session: "S1" };
const page = { kind: "page", page: keys.page } as const;
const scriptSource = { files: [{ path: "Run.cs", bytesBase64: "YQ==" }] };
const catalogRow = (kind: "page" | "revit"): Capability => ({
  kind,
  key: keys[kind],
  icon: defaultCapabilityIcon(kind),
  title: kind,
  description: "",
  needs: "nothing",
  effect: "command",
  mutates: false,
  principal: ["human", "pea", "page"],
  input: {},
  source: "fixture",
  rank: 0,
  availability: { state: "available" },
});

function host(
  scriptMode: ScriptMode | null = "ReadOnly",
  postPort?: CapabilityActPorts["postRevit"],
  script = vi.fn<CapabilityActPorts["script"]>(async () => ({
    sourceBundle: scriptSource,
    mode: scriptMode ?? undefined,
  })),
) {
  const postRevit = vi.fn<CapabilityActPorts["postRevit"]>(async (id, exact, commandId) =>
    actionReceiptSchema.parse({
      key: "revit.apply.command.execute",
      input: { commandId },
      target: exact,
      id,
      caller: human,
      basis: null,
      state: "succeeded",
      retirements: "none",
      steps: [],
      prepared: { state: "unprepared" },
      recovery: [],
      startedAt: new Date().toISOString(),
      result: { commandId },
    }),
  );
  const read = vi.fn(async () => ({
    at: "",
    machine: discoveryMachine(machineFixture()),
    sources: {},
    diagnostics: [],
    capabilities: [
      catalogRow("page"),
      { ...catalogRow("revit"), availability: { state: "unavailable" as const, reason: "Stale" } },
    ],
  }));
  const shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [] },
      lineage: {},
      selected: null,
      seen: {},
      replies: {},
    },
    persist: () => {},
  });
  const ready = shell.ingest({
    documents: [{ key, fence }],
    sessions: { sessions: [] },
    lineage: [],
  });
  const routes = createPeRoutes({
    shell,
    registrations: [],
    store: {
      getState: async () => null,
      ...memoryLanding(),
      moveState: async () => false,
      setState: async () => {},
    },
    capabilityAct: {
      hostBaseUrl: "http://127.0.0.1:9",
      pages: async (scope) => [
        catalogRow("page"),
        ...(scope.documentKey === key ? [{ ...catalogRow("page"), key: keys.projectPage }] : []),
      ],
      postRevit: postPort ?? postRevit,
      script,
    },
    capabilityCatalog: {
      read,
      search: async () => ({ capabilities: [], sources: {}, diagnostics: [] }),
    },
  });
  dispatch.mockImplementation(async (operation, input) => ({ operation, input }));
  const post = async (
    body: unknown,
    caller: Parameters<typeof actAs>[0] = human,
    path = "/pe/do",
  ) => {
    await ready;
    return actAs(caller, () =>
      routes.fetch(
        new Request(`http://127.0.0.1:9${path}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      ),
    );
  };
  return { routes, post, postRevit, read, shell, ready, script };
}

test("a pane press keeps the Page resolver and skips recovery before sealing the source", async () => {
  const { post, script } = host();
  const run = { thread: "pane", turn: "turn", attempt: "attempt" };
  const initiator = {
    kind: "pea",
    context: "current-call-context",
    thread: run.thread,
    run: { ...run, engineCallId: "tool-call" },
    root: run,
  } as const;
  const id = randomUUID();
  const grant = mintPageDoor(keys.page, "/pages/todo/act", "S1", {
    initiator,
    sourceRevision: scriptSourceBundleRevision(scriptSource),
    actionId: id,
    target,
    script: keys.script,
  });
  try {
    const identity = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: reveal(grant.token) });
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    expect(identity.caller).toMatchObject({ ...page, initiator });
    expect(originOf(identity.caller)).toEqual({ caller: initiator, run, root: run });
    const outcome = await (
      await post(
        {
          key: keys.script,
          target,
          mode: "full",
          id,
          input: { scriptContent: "inline source" },
        },
        identity.caller,
      )
    ).json();
    expect(outcome).toMatchObject({ kind: "executed" });
  } finally {
    grant.retire();
  }
  expect(recoverEarly).not.toHaveBeenCalled();
  expect(script).toHaveBeenLastCalledWith(
    keys.script,
    expect.objectContaining({ documentKey: key }),
    keys.page,
  );
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    "scripting.execute",
    {
      sourceBundle: scriptSource,
      sourcePath: "Run.cs",
      permissionMode: "ReadOnly",
    },
    expect.anything(),
  );
});

test("the pane's one journal lookup recovers only its sealed receipt and gives Pea the same action ID", async () => {
  const root = await mkdtemp(join(tmpdir(), "pane-receipt-"));
  const journal = journalAt(join(root, "journal.jsonl"), Date.now);
  const id = randomUUID();
  const initiator = {
    kind: "pea",
    context: "original",
    thread: "pane",
    run: { thread: "pane", turn: "turn", engineCallId: "press" },
  } as const;
  const sourceRevision = scriptSourceBundleRevision(scriptSource);
  const mint = (spec: Parameters<typeof mintPageDoor>[3]) => {
    const grant = mintPageDoor(keys.page, "/pages/todo/act", "S1", spec);
    onTestFinished(grant.retire);
    const identity = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: reveal(grant.token) });
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    return identity.caller;
  };
  onTestFinished(async () => {
    await journal.close();
    await rm(root, { recursive: true, force: true });
  });
  const press = { initiator, sourceRevision, actionId: id, target, script: keys.script };
  const scoped = mint(press);
  const ordinary = mint(undefined);
  const intent = {
    id,
    target,
    key: "scripting.execute",
    input: { sourcePath: "Run.cs", sourceBundle: scriptSource, permissionMode: "ReadOnly" },
  };
  const submit = (caller: typeof scoped, action = intent) =>
    journal.invoke(action, { caller, basis: null });
  await submit(ordinary);
  await expect(journal.readFor(scoped, key, id)).rejects.toThrow();
  await expect(submit(scoped)).rejects.toThrow(/belongs to another caller/);

  const fresh = { ...intent, id: randomUUID() };
  const freshCaller = mint({ ...press, actionId: fresh.id });
  await expect(
    submit(freshCaller, { ...fresh, input: { ...fresh.input, sourceBundle: { files: [] } } }),
  ).rejects.toThrow(/disclosed script or its opening changed/);
  await expect(
    submit(freshCaller, {
      ...fresh,
      target: { ...target, fence: { ...fence, openId: "replacement" } },
    }),
  ).rejects.toThrow(/disclosed script or its opening changed/);
  await submit(freshCaller, fresh);
  const wire = (await journal.readFor(initiator, key, fresh.id))[0];
  expect(wire).toMatchObject({ id: fresh.id, caller: { ...page, initiator }, target });
  await expect(journal.readFor(freshCaller, key, fresh.id)).resolves.toEqual([wire]);
  await expect(journal.readFor(pea("another-thread"), key, fresh.id)).rejects.toThrow();
});

test("the five HTTP keys resolve once and a tool opens without a surface", async () => {
  const { post, shell } = host();
  const act = async (body: object) => (await post(body)).json();
  expect(await act({ key: keys.op, target })).toMatchObject({
    kind: "executed",
    result: { kind: "immediate", data: { operation: "revit.context.summary" } },
  });
  expect(
    await act({ key: keys.script, target, mode: "full", input: { sourcePath: "unadmitted.cs" } }),
  ).toMatchObject({
    kind: "executed",
    result: {
      data: {
        input: { sourcePath: "Run.cs", sourceBundle: scriptSource, permissionMode: "ReadOnly" },
      },
    },
  });
  expect(await act({ key: keys.page, opening: openIdentity(shell), surface: "web" })).toMatchObject(
    {
      kind: "opened",
      place: { route: "page" },
      href: expect.stringMatching(/^\/page\?place=/),
    },
  );
  expect(
    await act({ key: keys.tool, opening: openIdentity(shell), surface: "revit-palette" }),
  ).toMatchObject({
    kind: "opened",
    place: { route: "settings" },
    href: expect.stringMatching(/^\/settings\?place=/),
  });
  expect(await act({ key: keys.revit, target })).toEqual({ kind: "posted", commandId: "ID_LINE" });
  expect(await act({ key: keys.tool, opening: openIdentity(shell) })).toMatchObject({
    kind: "opened",
  });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ documentKey: key, documentFence: fence });
});

test("an operation read projects its call response or typed refusal", async () => {
  const { post } = host();
  const call = (reply: unknown) =>
    dispatch.mockImplementationOnce(async (_operation, _input, context: AdmissionContext) => {
      await context.resolveTarget?.({ door: "call", needs: "document", mutates: false });
      return reply;
    });
  call({ ok: true, response: { title: "Model" } });
  expect(await (await post({ key: keys.op, target })).json()).toEqual({
    kind: "executed",
    result: { kind: "immediate", data: { title: "Model" } },
  });
  call({ ok: false, message: "The opening is unavailable." });
  expect(await (await post({ key: keys.op, target })).json()).toEqual({
    kind: "refused",
    refused: true,
    code: "capability.call-refused",
    reason: "The opening is unavailable.",
  });
});

test("a canonical Revit key dispatches with a cold or stale catalog and reports the live refusal", async () => {
  const { routes, post, postRevit, read } = host();
  const act = async () => (await post({ key: keys.revit, target })).json();
  expect(await act()).toEqual({ kind: "posted", commandId: "ID_LINE" });
  expect(read).not.toHaveBeenCalled();
  const catalog = await routes.fetch(new Request("http://127.0.0.1:9/pe/capabilities"));
  expect((await catalog.json()).capabilities).toContainEqual(
    expect.objectContaining({
      key: keys.revit,
      availability: { state: "unavailable", reason: "Stale" },
    }),
  );
  const succeeded = await postRevit.mock.results[0]!.value;
  if (succeeded.state !== "succeeded") throw Error("Expected a successful post");
  const { outcome: _outcome, result: _result, ...attempt } = succeeded;
  postRevit.mockResolvedValueOnce(
    actionReceiptSchema.parse({
      ...attempt,
      state: "failed",
      status: 409,
      error: "Cannot post",
      issues: [
        {
          instancePath: "$.commandId",
          code: "RibbonCommandUnavailable",
          message: "Cannot post",
          severity: "error",
        },
      ],
    }),
  );
  expect(await act()).toEqual({
    kind: "refused",
    refused: true,
    code: "revit.command.unavailable",
    reason: "Cannot post",
  });
  expect(postRevit).toHaveBeenLastCalledWith(
    expect.any(String),
    target,
    "ID_LINE",
    human,
    undefined,
  );
  expect(read).toHaveBeenCalledTimes(1);
});

test.each(["live", "recovered"])("a ribbon acknowledgement must match (%s)", async (source) => {
  const leaf = "revit.apply.command.execute";
  const root = await mkdtemp(join(tmpdir(), "toolbar-post-"));
  const journal = journalAt(join(root, "journal.jsonl"), Date.now);
  const session = sessionView({
    ...hostOwnership,
    connected: true,
    sessionId: "S1",
    processId: 42,
    processStartUtcUnixMs: 1000,
    state: { openDocuments: [{ key, fence, openId: fence.openId }] },
  });
  let attached = true;
  let answer = "ID_LINE";
  let savedReply: { requestId: string; commandId: string } | undefined;
  const sdk = async (args: readonly string[]) => {
    if (args[0] !== "op") return sdkSessions(args);
    if (!savedReply) throw Error("No native acknowledgement was saved");
    const { requestId, commandId } = savedReply;
    expect(args).toEqual(nativeReceiptArgs(requestId, originalProcess, leaf));
    return sdkEnvelope({
      requestId,
      state: "ok",
      receipt: { ...originalProcess, requestId, key: leaf, verdict: "ok" },
      response: { payload: { commandId }, touched: { kind: "none" } },
    });
  };
  const sent = vi.fn();
  const bridge = detachedBridge({
    list: Effect.sync(() => (attached ? [session] : [])),
    invoke: (operation, input, act, attachment, _hint, requestId) =>
      Effect.gen(function* () {
        const ran = { session: "S1", document: fence.openId };
        if (operation === "host.ops.catalog")
          return {
            value: { hostContractVersion: HOST_CONTRACT_VERSION, keys: [leaf] },
            target: ran,
          };
        sent(operation, input, act, attachment, yield* CatalogCommand, requestId);
        yield* Effect.promise(() => markDispatched(requestId!, "bridge"));
        if (answer === "lost") return yield* Effect.fail(new BridgeError("Reply lost", 503));
        yield* Effect.promise(() => recordNativeTerminal(requestId!, { kind: "none" }));
        return { value: { commandId: answer }, target: ran };
      }),
  });
  const server = await serveRoutes(
    callRouteOver(journal, undefined, { sdk }).pipe(Layer.provide(testHostInputs)),
    bridge,
    Layer.succeed(SdkDriver, (args) => Effect.promise(() => sdkSessions(args))),
    human,
  );
  onTestFinished(async () => {
    await server.close();
    await journal.close();
  });
  const { post } = host("ReadOnly", async (id, exact, commandId, caller, parent) => {
    const row = await journal.invoke(
      { id, key: leaf, target: exact, input: { commandId } },
      { caller, parent, basis: null },
    );
    return row.state === "running" ? journal.wait(id) : row;
  });
  const act = async (id: string, requested = target) =>
    (await post({ id, key: keys.revit, target: requested })).json();
  const admission = (id: string) => ({ id, key: leaf, target, input: { commandId: "ID_LINE" } });
  const id = randomUUID();
  expect(await act(id)).toEqual({ kind: "posted", commandId: "ID_LINE" });
  const receipt = await journal.wait(id);
  expect(receipt).toMatchObject({
    ...admission(id),
    caller: human,
    state: "succeeded",
    result: { commandId: "ID_LINE" },
    steps: [{ key: leaf, state: "succeeded", result: { commandId: "ID_LINE" } }],
  });
  expect(await act(id)).toEqual({ kind: "posted", commandId: "ID_LINE" });
  expect(sent).toHaveBeenCalledExactlyOnceWith(
    leaf,
    { commandId: "ID_LINE" },
    { key, fence },
    "S1",
    "route:capabilities.act",
    receipt.steps[0]!.id,
  );
  for (const directId of [id, randomUUID()]) {
    expect(await (await post({ ...admission(directId), key: `op:${leaf}` })).json()).toMatchObject({
      kind: "refused",
      code: "capability.not-actionable",
    });
    const denied = await fetch(server.base + "/actions", {
      method: "POST",
      body: JSON.stringify(admission(directId)),
    });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({
      code: "capability.not-actionable",
      notDispatched: true,
    });
  }
  expect(dispatch).not.toHaveBeenCalled();
  const unowned = await journal.invoke(admission(randomUUID()), { caller: human, basis: null });
  expect(await journal.wait(unowned.id)).toMatchObject({ state: "failed", steps: [] });
  expect(sent).toHaveBeenCalledTimes(1);

  answer = source === "recovered" ? "lost" : "ID_OTHER";
  const mismatchId = randomUUID();
  const unconfirmed = capabilityActOutcomeSchema.parse(await act(mismatchId));
  let uncertain = await journal.wait(mismatchId);
  if (source === "recovered") {
    expect(uncertain.state).toBe("unknown");
    savedReply = { requestId: uncertain.steps[0]!.id, commandId: "ID_OTHER" };
    uncertain = await journal.recover(mismatchId);
  }
  expect(uncertain).toMatchObject({
    ...admission(mismatchId),
    state: "unknown",
    steps: [
      {
        key: leaf,
        state: "unknown",
        dispatchedAt: expect.any(String),
        bridgeReply: "touched",
        evidence: { result: { commandId: "ID_OTHER" } },
      },
    ],
  });
  expect(uncertain).not.toHaveProperty("notDispatched");
  expect(uncertain.steps[0]).not.toHaveProperty("notDispatched");
  expect(unconfirmed).toMatchObject({
    kind: "refused",
    code: "capability.post-unconfirmed",
    actionId: mismatchId,
    reason: expect.stringContaining(mismatchId),
  });
  expect(await act(mismatchId)).toEqual(unconfirmed);
  const stored = await fetch(server.base + "/actions?id=" + mismatchId);
  expect(stored.status).toBe(200);
  expect(await stored.json()).toEqual([uncertain]);
  expect(sent).toHaveBeenCalledTimes(2);
  expect(await act(randomUUID(), { ...target, session: "elsewhere" })).toMatchObject({
    kind: "refused",
  });
  attached = false;
  expect(await act(randomUUID())).toMatchObject({ kind: "refused" });
  expect(sent).toHaveBeenCalledTimes(2);
});

test.each([
  [null, "full", "WriteTransaction"],
  ["NoTransaction", "full", "NoTransaction"],
  ["WriteTransaction", "safe", "ReadOnly"],
] as const)("script declaration %s in %s mode uses %s", async (declaration, mode, expected) => {
  const { post } = host(declaration);
  expect(await (await post({ key: keys.script, target, mode })).json()).toMatchObject({
    kind: "executed",
    result: { data: { input: { permissionMode: expected } } },
  });
});

test("Pea sends the same five keys and publishes the Place to its conversation", async () => {
  const { routes, ready } = host();
  await ready;
  const caller = pea("wanted");
  fakeRuntimeHost("http://127.0.0.1:9");
  const opened: unknown[] = [];
  const stop = routes.observe(
    { kind: "world" },
    (frame) => {
      if (frame.kind !== "event") return;
      const event = frame.value as { type: string; route: string; place: string; thread: string };
      if (event.type === "route-view-open") opened.push(event);
    },
    undefined,
  );
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    actAs(caller, () => routes.fetch(new Request(input, init))),
  );
  try {
    for (const [kind, actKey] of Object.entries(keys)) {
      const needsDocument = ["op", "script", "revit", "projectPage"].includes(kind);
      expect(
        await actAs(caller, () =>
          peDo.execute(
            {
              key: actKey,
              ...(needsDocument ? { documentKey: key, session: "S1" } : {}),
            },
            undefined,
          ),
        ),
      ).toMatchObject({ ok: true, key: actKey });
    }
    expect(opened).toMatchObject([
      { route: "page", place: expect.any(String) },
      { route: "page", place: expect.any(String) },
      { route: "settings", place: expect.any(String) },
    ]);
  } finally {
    stop();
  }
});

test("the Page door forwards all five keys with its minted identity and its load's document", async () => {
  const { post, shell } = host();
  const directory = await mkdtemp(join(tmpdir(), "toolbar-act-"));
  const root = join(directory, "Pages");
  await mkdir(join(root, "todo"), { recursive: true });
  await writeFile(join(root, "todo", "index.html"), "<title>Todo</title>");
  const sent: Array<{ path: string; body: unknown }> = [];
  const pages = createPagesHandler(
    root,
    undefined,
    {
      sessions: async () => [
        {
          session: "S1",
          documents: [
            {
              key,
              fence,
              openId: fence.openId,
              title: "Model",
              isFamilyDocument: false,
              isActive: true,
            },
          ],
        },
      ],
      forward: async (path, headers, body) => {
        sent.push({ path, body });
        const minted = callerOf({ kind: "local" }, headers);
        expect(minted).toMatchObject({ caller: page });
        return "caller" in minted
          ? post(body, minted.caller, path)
          : Response.json(minted, { status: 403 });
      },
    },
    undefined,
    stateFixture(join(directory, "state")),
  );
  const pagePost = (
    path: string,
    method: string,
    body: unknown,
    caller = page as Parameters<typeof actAs>[0],
  ) =>
    actAs(caller, () =>
      pages(new Request(`http://127.0.0.1:9${path}`, { method, body: JSON.stringify(body) })),
    );
  // A load names the document the host served the Page on (ADR 0062); a Page opened on none still opens.
  const loaded = (document: typeof key | null) => ({
    ...page,
    load: { document, expiresAt: Date.now() + 60_000 },
  });
  for (const actKey of [keys.page, keys.tool])
    expect(
      await (
        await pagePost(
          "/pages/todo/act",
          "POST",
          { key: actKey, opening: openIdentity(shell) },
          loaded(null),
        )
      ).json(),
    ).toMatchObject({ kind: "opened" });
  for (const [actKey, path] of [
    [keys.projectPage, "/page"],
    [keys.tool, "/settings"],
  ]) {
    const answer = await (
      await pagePost(
        "/pages/todo/act",
        "POST",
        { key: actKey, opening: openIdentity(shell) },
        loaded(key),
      )
    ).json();
    expect(answer).toMatchObject({
      kind: "opened",
      href: `${path}?place=${answer.place.id}`,
      place: { document: key },
    });
    expect(sent.at(-1)?.body).toMatchObject({ target: { kind: "document", key, fence } });
  }
  for (const actKey of [keys.op, keys.script, keys.revit])
    expect(
      await (
        await pagePost(
          "/pages/todo/act",
          "POST",
          { key: actKey, expectedDocument: { key, fence } },
          loaded(key),
        )
      ).json(),
    ).toMatchObject({ kind: actKey === keys.revit ? "posted" : "executed" });
  expect(sent.map(({ path }) => path)).toEqual(Array(7).fill("/pe/do"));
  expect(sent.at(-1)?.body).toMatchObject({ target });
});

test("pe_do opens the Page on its load's document and reuses the saved Place", async () => {
  const { routes, shell, ready } = host();
  await ready;
  const caller = { ...page, load: { document: key, expiresAt: Date.now() + 60_000 } };
  fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    actAs(caller, () => routes.fetch(new Request(input, init))),
  );
  const run = () => actAs(caller, () => peDo.execute({ key: keys.page }, undefined));
  const first = await run();
  expect(first).toMatchObject({
    ok: true,
    result: {
      kind: "opened",
      place: {
        route: "page",
        fields: { page: { kind: "ids", ids: [expect.stringContaining("todo")] } },
        document: key,
      },
    },
  });
  expect(await run()).toEqual(first);
  const frame = shell.read().Places;
  expect(frame.outcome).toMatchObject({
    kind: "success",
    value: { places: [expect.objectContaining({ document: key })] },
  });
});

test("strip-pane-open commits the Page on the strip's document and returns its pane href", async () => {
  const { post, shell } = host();
  const caller = {
    ...page,
    load: {
      document: key,
      expiresAt: Date.now() + 60_000,
      view: { id: randomUUID(), surface: "revit-strip" as const, session: "S1" },
    },
  };
  const result = capabilityActOutcomeSchema.parse(
    await (
      await post({ key: keys.page, opening: openIdentity(shell), surface: "revit-strip" }, caller)
    ).json(),
  );
  expect(result.kind).toBe("opened");
  if (result.kind !== "opened") throw Error("The strip did not open a Place");
  expect(result.place.document).toBe(key);
  expect(result.href).toBe(`/page?place=${result.place.id}`);
});

test.each(["named target", "Page load"])(
  "Page Open refuses a closed document from its %s without saving a Place",
  async (source) => {
    const { post, ready, shell } = host();
    await ready;
    const root = await mkdtemp(join(tmpdir(), "page-open-closed-"));
    await mkdir(join(root, "todo"));
    await writeFile(join(root, "todo", "index.html"), "<title>Todo</title>");
    const closed = fixtureDocumentKey("closed-opening");
    const pages = createPagesHandler(
      root,
      undefined,
      {
        sessions: async () => [],
        forward: async (path, headers, body) => {
          const minted = callerOf({ kind: "local" }, headers);
          if (!("caller" in minted)) throw Error("The Page door did not mint a caller.");
          return post(body, minted.caller, path);
        },
      },
      undefined,
      stateFixture(join(root, "state")),
    );
    const named = source === "named target";
    const caller = named
      ? human
      : { ...page, load: { document: closed, expiresAt: Date.now() + 60_000 } };
    const response = await actAs(caller, () =>
      pages(
        new Request(`http://127.0.0.1:9/pages/todo/act${named ? `?target=${closed}` : ""}`, {
          method: "POST",
          body: JSON.stringify({ key: keys.tool, opening: openIdentity(shell) }),
        }),
      ),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      notDispatched: true,
      resolution: { kind: "choose" },
      message: expect.stringContaining("the Page's document is not one open document"),
    });
    expect(shell.read().Places.outcome).toMatchObject({ kind: "success", value: { places: [] } });
  },
);
