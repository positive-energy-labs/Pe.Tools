import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../host-contracts/tests/agent/document-fixture.ts";
import { machineFixture } from "../../host-contracts/tests/agent/machine-fixture.ts";
import { readOutbox, withInvocationContext } from "@pe/runtime/context";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { peDo, peRead } from "../src/pea/capability-tools.ts";
import { buildCapabilities } from "../src/pea/capabilities.ts";
import { readAction, submitAction } from "../src/shared/action-client.ts";
import type { HostOperationDefinition } from "@pe/host-contracts/contracts";
import { bodyText } from "./body-text.ts";
import { canonicalDo } from "../../../apps/host/tests/canonical-do-fixture.mjs";
import { peRoutes } from "../src/pea/product-catalog.generated.ts";
import { randomUUID } from "node:crypto";

const actPath = peRoutes["capabilities.act"].path;
const attempt = "00000000-0000-4000-8000-000000000001";

const operations: HostOperationDefinition[] = [
  {
    subject: "None",
    touches: "Metadata",
    effect: "ModelWrite",
    cardinality: "One",
    costTier: "Cheap",
    key: "scripting.execute",
    intent: "Mutate",
    needs: "document",
  },
  {
    subject: "None",
    touches: "Metadata",
    effect: "ModelWrite",
    cardinality: "One",
    costTier: "Cheap",
    key: "scripting.workspace.bootstrap",
    intent: "Mutate",
    needs: "nothing",
  },
  {
    subject: "None",
    touches: "Metadata",
    effect: "ModelWrite",
    cardinality: "One",
    costTier: "Cheap",
    key: "pod.import",
    intent: "Mutate",
    needs: "nothing",
  },
  {
    subject: "None",
    touches: "Metadata",
    effect: "ModelWrite",
    cardinality: "One",
    costTier: "Cheap",
    key: "pod.export",
    intent: "Mutate",
    needs: "nothing",
  },
  {
    subject: "None",
    touches: "Metadata",
    effect: "Read",
    cardinality: "One",
    costTier: "Cheap",
    key: "revit.context.summary",
    intent: "Read",
    needs: "document",
  },
];
const ref = fixtureDocumentKey("admitted-document");
const target = { kind: "document", key: ref } as const;
const fence = fixtureFence({ openId: "open-A" });
const destination = { ...target, fence };
const receipt = (admission: Record<string, unknown>) => {
  return {
    ...admission,
    caller: { kind: "pea", context: "c", thread: "t" },
    basis: null,
    state: "succeeded",
    result: { done: true },
    steps: [],
    prepared: { state: "unprepared" },
    recovery: [],
    startedAt: new Date(0).toISOString(),
  };
};

function host(
  prior?: Record<string, unknown>,
  scriptResponse?: Record<string, unknown>,
  sdkSessionId?: string,
) {
  const posts: Record<string, unknown>[] = [];
  const reads: string[] = [];
  let saved: Record<string, unknown> | undefined;
  const act = canonicalDo("http://admission.test");
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    reads.push(url.pathname);
    if (url.pathname === actPath) return act(new Request(input, init));
    if (url.pathname === "/actions") {
      if (init?.method !== "POST")
        return Response.json(prior ? [prior] : scriptResponse && saved ? [saved] : []);
      const body = JSON.parse(await bodyText(init));
      posts.push(body);
      if (prior) return Response.json(prior);
      saved = receipt(body);
      if (scriptResponse && body.key === "scripting.execute") {
        saved.result = scriptResponse;
        saved.prepared = { state: "ready", value: { sourceBundle: "s".repeat(5000) } };
      }
      return Response.json(saved);
    }
    if (prior && !(sdkSessionId && url.pathname === "/call"))
      throw Error("Replay must not consult a live catalog or target");
    if (url.pathname === "/pe/capabilities")
      return Response.json({
        at: new Date(0).toISOString(),
        sources: {},
        diagnostics: [],
        machine: machineFixture(),
        capabilities: buildCapabilities({ ops: operations, routes: [], packages: [], skills: [] }),
      });
    if (url.pathname === "/ops") return Response.json({ operations, bridgeSessionId: "A" });
    if (url.pathname === "/call") {
      const body = JSON.parse(await bodyText(init));
      if (body.key === "bridge.sessions.list")
        return Response.json({
          sessions: [
            {
              sessionId: "A",
              sdkSessionId,
              connected: true,
              openDocuments: [
                {
                  openId: fence.openId,
                  key: target.key,
                  fence,
                  address: "C:/A.rvt",
                  isFamilyDocument: false,
                },
              ],
            },
          ],
        });
      if (body.key === "revit.context.summary") return Response.json({ title: "A" });
      throw Error(`Raw mutation on /call: ${body.key}`);
    }
    throw Error(`Unexpected ${url.href}`);
  });
  return { posts, reads };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test.each(["unknown", "incomplete"] as const)(
  "%s clears the acknowledged outbox slot",
  async (state) => {
    const admission = {
      id: state,
      key: "scripting.workspace.bootstrap",
      target: { kind: "host" as const },
      input: {},
    };
    const slot = `terminal-${state}`;
    host({
      ...receipt(admission),
      state,
      status: 503,
      error: state,
      result: state === "incomplete" ? null : undefined,
    });
    expect(await submitAction(admission, "http://admission.test", 1000, slot)).toMatchObject({
      state,
    });
    expect(readOutbox(slot)).toBeUndefined();
  },
);

const call = (tool: typeof peDo | typeof peRead, input: Record<string, unknown>, id = attempt) =>
  withInvocationContext({ hostBaseUrl: "http://admission.test" }, () =>
    tool.execute!(
      { timeoutSeconds: 30, ...input } as never,
      { agent: { toolCallId: id } } as never,
    ),
  ) as Promise<Record<string, unknown>>;

test("pe_do returns a succeeded script's output once and points to its complete receipt", async () => {
  const scriptResponse = {
    status: "Succeeded",
    output: "x".repeat(8000),
    data: { answer: 42 },
    diagnostics: [
      { stage: "resolve", severity: "Info", message: "reference resolved".repeat(200) },
      { stage: "compile", severity: "Warning", message: "Exact warning" },
    ],
  };
  const { posts } = host(undefined, scriptResponse);
  const output = await call(peDo, {
    key: "op:scripting.execute",
    target,
    input: { scriptContent: "x" },
  });
  expect(output).toMatchObject({
    ok: true,
    result: {
      ok: true,
      response: {
        output: scriptResponse.output,
        data: scriptResponse.data,
        diagnostics: scriptResponse.diagnostics.slice(1),
        diagnosticCounts: { resolve: 1, compile: 1 },
      },
      action: { id: attempt, state: "succeeded" },
      fullReceipt: { key: "op:action.read", input: { id: attempt } },
    },
  });
  expect(JSON.stringify(output).length).toBeLessThan(16_000);
  expect(JSON.stringify(output)).not.toContain("sourceBundle");
  expect(JSON.stringify(output)).not.toContain("reference resolved");
  const original = await readAction(attempt, "http://admission.test");
  expect(original).toMatchObject({
    state: "succeeded",
    result: scriptResponse,
    prepared: { state: "ready", value: { sourceBundle: "s".repeat(5000) } },
  });
  expect(posts).toHaveLength(1);
});

test("a failed script keeps its whole result, resolve diagnostics included", async () => {
  const scriptResponse = {
    status: "CompilationFailed",
    output: "partial output",
    diagnostics: [{ stage: "resolve", severity: "Info", message: "Needed reference detail" }],
  };
  host(undefined, scriptResponse);
  const output = await call(peDo, {
    key: "op:scripting.execute",
    target,
    input: { scriptContent: "x" },
  });
  expect((output.result as Record<string, unknown>).response).toEqual(scriptResponse);
});

test("pe_do admits native and semantic commands with exact Work intent and no actor", async () => {
  const { posts } = host();
  expect(
    await call(peDo, { key: "op:scripting.execute", target, input: { scriptContent: "x" } }),
  ).toMatchObject({ ok: true });
  const hostOperations = ["scripting.workspace.bootstrap", "pod.import", "pod.export"].map(
    (key) => ({ key, id: randomUUID() }),
  );
  for (const { key, id } of hostOperations) {
    const result = await call(
      peDo,
      {
        key: `op:${key}`,
        ...(key === "scripting.workspace.bootstrap" ? { target: { id: "A" } } : {}),
      },
      id,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  }
  const work = {
    key: { binding: "workspace", route: "takeoffs", target: null, work: "reviewed" },
    revision: 13,
  };
  const partitionId = randomUUID();
  const partition = await call(peDo, {
    key: "op:takeoffs.partition",
    actionId: partitionId,
    target,
    input: { work },
  });
  expect(partition, JSON.stringify(partition)).toMatchObject({ ok: true });
  expect(posts).toMatchObject([
    {
      id: attempt,
      key: "scripting.execute",
      target: destination,
      input: { scriptContent: "x" },
    },
    ...hostOperations.map(({ key, id }) => ({
      id,
      key,
      target:
        key === "scripting.workspace.bootstrap"
          ? { kind: "session", session: "A" }
          : { kind: "host" },
    })),
    {
      id: partitionId,
      key: "takeoffs.partition",
      target: destination,
      input: { work },
    },
  ]);
  expect(posts.at(-1)?.input).not.toHaveProperty("bases");
  for (const post of posts) expect(post).not.toHaveProperty("actor");
});

test("pe_do never takes a session from the catalog echo: a session op without a named session refuses", async () => {
  // The /ops stub answers bridgeSessionId "A", as a host with one attached Revit once did.
  const { posts } = host();
  const result = await call(peDo, { key: "op:scripting.workspace.bootstrap" }, randomUUID());
  expect(result, JSON.stringify(result)).toMatchObject({
    isError: true,
    refusal: { reason: "'scripting.workspace.bootstrap' requires an exact Revit session" },
  });
  expect(posts).toEqual([]);
});

test("pe_read refuses mutations; pe_do refuses unknown and missing or closed targets before admission", async () => {
  const { posts } = host();
  expect(await call(peRead, { key: "op:scripting.execute", target })).toMatchObject({
    isError: true,
    content: expect.stringContaining("pe_do"),
  });
  for (const input of [
    { key: "op:missing", target },
    { key: "op:scripting.execute" },
    {
      key: "op:scripting.execute",
      target: { kind: "document", key: fixtureDocumentKey("A/closed") },
    },
  ])
    expect(await call(peDo, input)).toMatchObject({ isError: true });
  expect(posts).toEqual([]);
  expect(await call(peRead, { key: "op:revit.context.summary", target })).toMatchObject({
    ok: true,
    result: { title: "A" },
  });
  expect(posts).toEqual([]);
});

test("pe_do replays the original receipt without catalog or target discovery and refuses changed intent or destination", async () => {
  const { posts, reads } = host(
    receipt({
      id: attempt,
      key: "scripting.execute",
      target: { ...destination, session: "original" },
      input: { scriptContent: "x" },
    }),
  );
  const input = { key: "op:scripting.execute", input: { scriptContent: "x" } };
  expect(await call(peDo, input)).toMatchObject({
    isError: true,
    content: expect.stringContaining("missing"),
  });
  expect(await call(peDo, { ...input, documentKey: ref, session: "original" })).toMatchObject({
    ok: true,
  });
  expect(await call(peDo, { ...input, documentKey: ref, session: "another" })).toMatchObject({
    isError: true,
    content: expect.stringContaining("target"),
  });
  expect(posts).toEqual([]);
  expect(
    await call(peDo, {
      key: "op:scripting.execute",
      documentKey: ref,
      input: { scriptContent: "changed" },
    }),
  ).toMatchObject({
    isError: true,
    content: expect.stringContaining("different intent or target"),
  });
  expect(
    await call(peDo, {
      key: "op:scripting.execute",
      input: { scriptContent: "x" },
      target: { kind: "document", key: fixtureDocumentKey("B/open-B") },
    }),
  ).toMatchObject({ isError: true, content: expect.stringContaining("target") });
  expect(posts).toHaveLength(0);
  expect(new Set(reads)).toEqual(new Set([actPath, "/actions"]));
});

test("pe_do recovers a draw by its original SDK key and immutable intent", async () => {
  const work = { key: { binding: "document", route: "rooms", target: target.key }, revision: 1 };
  const { posts, reads } = host(
    {
      ...receipt({ id: attempt, key: "rooms.draw", target: destination, input: { work } }),
      result: { value: { elementId: 13006878 } },
    },
    undefined,
    "public-A",
  );
  const retry = {
    key: "op:rooms.draw",
    actionId: attempt,
    target,
    input: { work },
  };
  const recovered = await call(peDo, retry);
  expect(recovered, JSON.stringify(recovered)).toMatchObject({
    ok: true,
    result: { id: attempt, result: { value: { elementId: 13006878 } } },
  });
  for (const changed of [
    { ...retry, input: { work: { ...work, revision: 2 } } },
    { ...retry, target: { ...retry.target, key: fixtureDocumentKey("another-model") } },
    { ...retry, target: { ...retry.target, key: fixtureDocumentKey("reopened-as-another-model") } },
  ])
    expect(await call(peDo, changed)).toMatchObject({
      isError: true,
      content: expect.stringContaining("different intent or target"),
    });
  expect(posts).toEqual([]);
  expect(new Set(reads)).toEqual(new Set([actPath, "/actions"]));
});

test("pe_do admits a lifecycle action at the session its input names, with no head lifetime", async () => {
  const { posts } = host();
  const session = {
    selection: { id: "dev" },
    process: { pid: 7, processStartUtc: "2026-10-13T00:00:00.0000000Z", executable: "Revit.exe" },
  };
  expect(
    await call(peDo, {
      key: "op:instances.stop",
      input: { session, unsaved: "keep" },
      actionId: attempt,
    }),
  ).toMatchObject({ ok: true });
  expect(posts).toMatchObject([
    {
      id: attempt,
      key: "instances.stop",
      target: { kind: "sdk-session", selection: { id: "dev" } },
    },
  ]);
});

test("semantic recovery normalizes declared defaults before reading a later thread or closed document", async () => {
  const selected = {
    work: {
      key: {
        binding: "document",
        route: "takeoffs",
        target: target.key,
      },
      revision: 13,
    },
  };
  const original = receipt({
    id: attempt,
    key: "takeoffs.sync",
    target: destination,
    input: selected,
  });
  const { posts, reads } = host(original);
  const recover = (input: Record<string, unknown>, override: unknown = target) =>
    withInvocationContext(
      { hostBaseUrl: "http://admission.test", headers: { "x-pe-context": "later-turn" } },
      () =>
        peDo.execute!(
          {
            key: "op:takeoffs.sync",
            actionId: attempt,
            input,
            target: override,
            timeoutSeconds: 30,
          } as never,
          { agent: { toolCallId: "new-call" } },
        ),
    );
  expect(await recover(selected)).toMatchObject({
    ok: true,
    target: { documentKey: ref },
    result: { id: attempt },
  });
  expect(await recover({ ...selected, work: { ...selected.work, revision: 14 } })).toMatchObject({
    isError: true,
    content: expect.stringContaining("different intent or target"),
  });
  expect(
    await recover(selected, {
      kind: "document",
      key: fixtureDocumentKey("B/open-B"),
    }),
  ).toMatchObject({ isError: true, content: expect.stringContaining("target") });
  expect(posts).toEqual([]);
  expect(new Set(reads)).toEqual(new Set([actPath, "/actions"]));
});

test("a canonical script replays its captured manifest identity and sourcePath without a current folder lookup", async () => {
  const sourceBundle = {
    files: [
      { path: "pod.json", bytesBase64: Buffer.from('{"id":"shelf-test"}').toString("base64") },
      { path: "src/Census.cs", bytesBase64: Buffer.from("sealed script").toString("base64") },
    ],
  };
  const prior = receipt({
    id: attempt,
    key: "scripting.execute",
    target: destination,
    input: {
      workspaceKey: "historical-folder",
      sourcePath: "src/Census.cs",
      sourceBundle,
      permissionMode: "ReadOnly",
    },
  });
  const before = JSON.stringify(prior);
  const { posts, reads } = host(prior);
  expect(
    await call(peDo, { key: "script:@shelf-test/src/Census.cs", documentKey: ref }),
  ).toMatchObject({ ok: true });
  expect(posts).toEqual([]);
  for (const key of ["script:@other/src/Census.cs", "script:@shelf-test/src/Other.cs"])
    expect(await call(peDo, { key, documentKey: ref })).toMatchObject({
      isError: true,
      content: expect.stringContaining("conflicts"),
    });
  expect(posts).toHaveLength(0);
  expect(new Set(reads)).toEqual(new Set([actPath, "/actions"]));
  expect(JSON.stringify(prior)).toBe(before);
});

test("a direct RPC caller recovers its original command before consulting a missing catalogue", async () => {
  const { HostRpcCaller } = await import("../src/shared/host-rpc-caller.ts");
  const input = { pod: "p", archivePath: "p.zip" };
  const prior = receipt({ id: "rpc-original", key: "pod.export", target: { kind: "host" }, input });
  const { posts, reads } = host(prior);
  const caller = new HostRpcCaller({
    hostBaseUrl: "http://admission.test",
    requestId: "rpc-original",
  });
  expect(await caller.callOperation("pod.export", input)).toMatchObject({
    ok: true,
    response: { done: true },
    action: { id: "rpc-original" },
  });
  expect(posts).toEqual([]);
  expect(reads).toEqual(["/actions"]);
});

import { runCapability } from "../src/shared/admission.ts";
import { ductsDocumentSchema } from "@pe/ducts-contract/system-work";
import { fansDocumentSchema } from "@pe/fans-contract/fans";
import { workHandle } from "@pe/host-contracts/agent";
test.each(["draft", "saved", "workspace", "host"] as const)(
  "Duct Systems preview reads exact %s Work with or without a Fans write scope",
  async (binding) => {
    for (const scoped of [false, true]) {
      const posts: unknown[] = [];
      const key =
        binding === "saved"
          ? {
              route: "duct-systems",
              binding: "document",
              target: fixtureDocumentKey("project:file:c:/models/a.rvt"),
            }
          : binding === "draft"
            ? {
                route: "duct-systems",
                binding: "document",
                target: fixtureDocumentKey("project:unsaved:ducts-draft"),
              }
            : binding === "workspace"
              ? { route: "duct-systems", binding, target: null, work: "draft" }
              : { route: "duct-systems", binding, target: null };
      const work = { key, revision: 3 };
      vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (
          url.pathname === "/pe/route-state/duct-systems" ||
          url.pathname === "/pe/route-state/fans"
        ) {
          const expected =
            binding === "saved" || binding === "draft"
              ? { target: key.target }
              : binding === "workspace"
                ? { work: "draft" }
                : {};
          expect(Object.fromEntries(url.searchParams)).toEqual(expected);
          // The fan walk lives in fans Work at the same document key (the host derive reads it there).
          return Response.json(
            url.pathname.endsWith("/fans")
              ? {
                  revision: 5,
                  handle: workHandle({ ...key, route: "fans" } as never, 5),
                  doc: fansDocumentSchema.parse(
                    scoped
                      ? {
                          writeIntent: {
                            edit: {
                              value: { walk: { unitId: 14577391, portIndex: 0 } },
                              by: "human",
                            },
                          },
                        }
                      : {},
                  ),
                }
              : {
                  revision: 3,
                  handle: workHandle(key as never, 3),
                  doc: ductsDocumentSchema.parse({
                    writeIntent: { edit: { value: { groups: ["group:g1"] }, by: "human" } },
                  }),
                },
          );
        }
        if (url.pathname === "/actions" && init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          posts.push(body);
          return Response.json(receipt(body));
        }
        throw Error(`Unexpected ${url.pathname}`);
      });
      const run = () =>
        runCapability(
          "sheet.plan",
          { work },
          {
            hostBaseUrl: "http://preflight.test",
            receipt: true,
            bridgeSessionId: "A",
            documentKey: ref,
            documentFence: fence,
          },
          { door: "command", mutates: false, needs: "project-document" },
        );
      expect(await run()).toMatchObject({ state: "succeeded" });
      expect(posts).toHaveLength(1);
    }
  },
);
test("a fans handle runs the losses preflight: it reads both Works at its document before any submission", async () => {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    seen.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
    return new Response("unavailable", { status: 503 });
  });
  const work = { key: { route: "fans", binding: "host", target: null }, revision: 1 };
  await expect(
    runCapability(
      "sheet.plan",
      { work },
      { hostBaseUrl: "http://preflight.test", receipt: true, documentKey: ref },
      { door: "command", mutates: false, needs: "project-document" },
    ),
  ).rejects.toThrow("before preview (503)");
  expect(seen.some((path) => path.endsWith("/duct-systems"))).toBe(true);
  expect(seen.some((path) => path.endsWith("/fans"))).toBe(true);
});

import { opWrites } from "../src/shared/admission.ts";
test("an unregistered sheet route submits through the generic path without product Work reads", async () => {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    seen.push(path);
    if (path === "/actions" && init?.method === "POST")
      return Response.json(receipt(JSON.parse(String(init.body))));
    throw Error(`Unexpected ${path}`);
  });
  const work = { key: { route: "pod.other", binding: "host", target: null }, revision: 1 };
  expect(
    await runCapability(
      "sheet.plan",
      { work },
      {
        hostBaseUrl: "http://preflight.test",
        receipt: true,
        bridgeSessionId: "A",
        documentKey: ref,
        documentFence: fence,
      },
      { door: "command", mutates: false, needs: "project-document" },
    ),
  ).toMatchObject({ state: "succeeded" });
  expect(seen).toEqual(["/actions"]);
});
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import {
  tsOnlyOperationCatalog,
  tsOnlyOperationSchemas,
  type TsOnlyOperationKey,
} from "../src/pea/product-operations.generated.ts";
test("the assembled local catalog has one row per assembled schema key", () => {
  expect(tsOnlyOperationCatalog.map((op) => op.key).sort()).toEqual(
    Object.keys(tsOnlyOperationSchemas).sort(),
  );
});
// Mutant: make opWrites read `intent` for a native op and the first two lines go red.
test("native and host-local ops select the write door by effect, regardless of intent", () => {
  const native = { key: "revit.context.view-image.focus", intent: "Read" } as const;
  expect(opWrites({ ...native, effect: "SessionWrite" })).toBe(true);
  const read = { ...native, effect: "TransactRead", intent: "Mutate" } as const;
  expect(opWrites(read)).toBe(false);
  for (const op of hostOpCatalog)
    expect(opWrites(op), op.key).toBe(
      ["Navigate", "Handoff", "SessionWrite", "ModelWrite"].includes(op.effect),
    );
  for (const op of tsOnlyOperationCatalog) {
    expect(opWrites(op), op.key).toBe(op.effect === "SessionWrite" || op.effect === "ModelWrite");
  }
});

// The generated table is the one declaration of local keys: one it does not hold fails `tsc`.
// @ts-expect-error not a declared local operation
void ("undeclared.operation" satisfies TsOnlyOperationKey);
