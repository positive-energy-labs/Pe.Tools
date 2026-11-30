import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  actionReceiptSchema,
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
import { fakeRuntimeHost } from "../../../packages/mcps/tests/runtime-host-fixture.ts";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { createPeRoutes } from "../src/pe-routes.ts";
import type { CapabilityActPorts } from "../src/capability-act.ts";
import { createPagesHandler } from "../src/pages-route.ts";
import { callerOf } from "../src/control.ts";
import { actAs, human, pea } from "./callers.ts";

const dispatch = vi.hoisted(() => vi.fn());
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
  recoverAction: async () => undefined,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  dispatch.mockReset();
});

const keys = {
  op: "op:revit.context.summary",
  script: "script:@demo/Run.cs",
  page: "page:@pages/todo",
  projectPage: "page:@project-pod/pages/report",
  tool: "route:fans.open",
  revit: "revit:ID_LINE",
} as const;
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

function host(scriptMode: ScriptMode | null = "ReadOnly") {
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
  const routes = createPeRoutes({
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
      postRevit,
      script: async () => ({ sourceBundle: scriptSource, mode: scriptMode ?? undefined }),
    },
    capabilityCatalog: { read },
  });
  dispatch.mockImplementation(async (operation, input) => ({ operation, input }));
  const post = (body: unknown, caller: Parameters<typeof actAs>[0] = human, path = "/pe/do") =>
    actAs(caller, () =>
      routes.fetch(
        new Request(`http://127.0.0.1:9${path}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      ),
    );
  return { routes, post, postRevit, read };
}

test("the five HTTP keys resolve once and an open with no surface refuses", async () => {
  const { post } = host();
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
  expect(await act({ key: keys.page, surface: "web" })).toMatchObject({
    kind: "opened",
    destination: { kind: "page", href: "/pages/todo/" },
  });
  expect(await act({ key: keys.tool, surface: "revit-palette" })).toMatchObject({
    kind: "opened",
    destination: { kind: "tool", href: "/fans" },
  });
  expect(await act({ key: keys.revit, target })).toEqual({ kind: "posted", commandId: "ID_LINE" });
  expect(await act({ key: keys.tool })).toMatchObject({
    kind: "refused",
    code: "capability.no-surface",
  });
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch.mock.calls[0]?.[2]).toMatchObject({ documentKey: key, documentFence: fence });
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

test("Pea sends the same five keys and its opens settle only on the matching conversation", async () => {
  const { routes, post } = host();
  const caller = pea("wanted");
  fakeRuntimeHost("http://127.0.0.1:9");
  const opened: string[] = [];
  const stop = routes.observe(
    { kind: "world" },
    (frame) => {
      if (frame.kind !== "event") return;
      const event = frame.value as {
        type: string;
        commandId: string;
        thread: string;
        route: string;
      };
      if (event.type !== "route-view-open") return;
      opened.push(event.route);
      void (async () => {
        expect(
          await (
            await post({ commandId: event.commandId, thread: "other" }, human, "/pe/do/opened")
          ).json(),
        ).toEqual({ ok: false });
        expect(await (await post(event, human, "/pe/do/opened")).json()).toEqual({ ok: false });
        await post({ commandId: event.commandId, thread: event.thread }, human, "/pe/do/opened");
      })();
    },
    undefined,
  );
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    actAs(caller, () => routes.fetch(new Request(input, init))),
  );
  try {
    for (const [kind, actKey] of Object.entries(keys).filter(([kind]) => kind !== "projectPage")) {
      const needsDocument = kind === "op" || kind === "script" || kind === "revit";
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
    expect(opened).toEqual([keys.page, "fans"]);
  } finally {
    stop();
  }
});

test("Pea refuses an open whose conversation never acknowledges", async () => {
  const { routes, post } = host();
  const delivered = Promise.withResolvers<void>();
  const stop = routes.observe({ kind: "world" }, (frame) => {
    if (frame.kind === "event") delivered.resolve();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const opening = post({ key: keys.page }, pea("absent"));
    await delivered.promise;
    await vi.advanceTimersByTimeAsync(8001);
    expect(await (await opening).json()).toMatchObject({
      kind: "refused",
      code: "capability.no-surface",
    });
  } finally {
    vi.useRealTimers();
    stop();
  }
});

test("the Page door forwards all five keys with its minted identity and exact pin", async () => {
  const { post } = host();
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
  for (const actKey of [keys.page, keys.tool])
    expect(await (await pagePost("/pages/todo/act", "POST", { key: actKey })).json()).toMatchObject(
      { kind: "opened" },
    );
  expect((await pagePost("/pe/pages/todo/binding", "PUT", { kind: "pinned", key }, human)).ok).toBe(
    true,
  );
  for (const [actKey, href] of [
    [keys.projectPage, `/pages/project-pod--report/?target=${encodeURIComponent(key)}`],
    [keys.tool, `/fans?target=${encodeURIComponent(key)}`],
  ]) {
    expect(await (await pagePost("/pages/todo/act", "POST", { key: actKey })).json()).toMatchObject(
      { kind: "opened", destination: { href } },
    );
    expect(sent.at(-1)?.body).toMatchObject({ target: { kind: "document", key, fence } });
  }
  for (const actKey of [keys.op, keys.script, keys.revit])
    expect(
      await (
        await pagePost("/pages/todo/act", "POST", {
          key: actKey,
          expectedDocument: { key, fence },
        })
      ).json(),
    ).toMatchObject({ kind: actKey === keys.revit ? "posted" : "executed" });
  expect(sent.map(({ path }) => path)).toEqual(Array(7).fill("/pe/do"));
  expect(sent.at(-1)?.body).toMatchObject({ target: { key, fence } });
});
