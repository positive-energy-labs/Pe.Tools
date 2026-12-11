import { cli } from "gunshi";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../host-contracts/tests/agent/document-fixture.ts";
import { PeaCliCommands } from "../src/pea/PeaCliCommands.ts";
import { fakeRuntimeHost } from "./runtime-host-fixture.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ref = fixtureDocumentKey("s/brodie-lifetime");
const key = ref;
const fence = fixtureFence({ openId: "brodie-lifetime" });
const row = (session: string, fenced = true) => ({
  sessionId: session,
  connected: true,
  openDocuments: [
    {
      openId: fence.openId,
      key,
      fence: fenced ? fence : null,
      title: "Brodie",
      isActive: false,
      isFamilyDocument: false,
    },
  ],
});
const operation = {
  subject: "None",
  touches: "Metadata",
  effect: "ModelWrite",
  cardinality: "One",
  costTier: "Cheap",
  key: "scripting.execute",
  intent: "Mutate",
  needs: "document",
};

/** A fixture host: the roster on /call, the catalog on /ops, and every admission kept. */
async function fixtureHost(sessions: unknown[]) {
  const base = await fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubEnv("PE_CONTEXT", "test-context");
  const admitted: Record<string, unknown>[] = [];
  const acts: unknown[] = [];
  const opsHeaders: Headers[] = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.pathname === "/ops") {
      opsHeaders.push(request.headers);
      return Response.json({ operations: [operation], bridgeSessionId: "s" });
    }
    if (url.pathname === "/call") return Response.json({ sessions });
    if (url.pathname === "/pe/do") {
      acts.push(await request.json());
      return Response.json({ kind: "executed", result: { kind: "immediate", data: null } });
    }
    if (url.pathname === "/actions" && request.method === "POST") {
      const body = (await request.json()) as Record<string, unknown>;
      admitted.push(body);
      return Response.json({
        ...body,
        caller: { kind: "human", via: "cli" },
        basis: null,
        state: "succeeded",
        result: { status: "Succeeded", executionId: "e", revitVersion: "2025" },
        steps: [],
        prepared: { state: "unprepared" },
        recovery: [],
        startedAt: new Date().toISOString(),
      });
    }
    throw Error(`Unexpected request ${request.method} ${url}`);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const commands = new PeaCliCommands({ hostBaseUrl: base });
  const script = commands.scriptCommand();
  const host = commands.hostCommand();
  return {
    admitted,
    acts,
    opsHeaders,
    script,
    execute: (...extra: string[]) =>
      cli(["execute", "--script-content", "WriteLine(1);", ...extra], script, {
        subCommands: script.subCommands,
      }),
    call: (...extra: string[]) =>
      cli(["call", "--key", "scripting.execute", ...extra], host, {
        subCommands: host.subCommands,
      }),
  };
}

// Mutants: submit the open reference without key and fence; take the first of two rows with one key;
// submit a row that has no fence yet. Each must fail through the CLI command, not a resolver helper.
test("script execute submits an exact opening and host call sends the canonical address to Do", async () => {
  const host = await fixtureHost([row("s")]);
  await host.execute("--document-key", key);
  await host.call("--document-key", key, "--request", '{"scriptContent":"WriteLine(1);"}');
  expect(host.admitted).toHaveLength(1);
  expect(host.admitted[0]?.target).toEqual({ kind: "document", key, fence });
  expect(host.acts).toEqual([
    {
      key: "op:scripting.execute",
      input: { scriptContent: "WriteLine(1);" },
      target: { kind: "document", key },
    },
  ]);
  // The address on the wire is the key alone, never a session or open id.
  for (const headers of host.opsHeaders) {
    expect(headers.get("x-pe-document-key")).toBe(encodeURIComponent(key));
    expect(headers.get("x-pe-open-document-id")).toBeNull();
    expect(headers.get("x-pe-bridge-session-id")).toBeNull();
  }
});

test("the CLI has no open-id document address", async () => {
  const { script } = await fixtureHost([]);
  const host = new PeaCliCommands().hostCommand();
  for (const command of [
    ...Object.values(script.subCommands),
    ...Object.values(host.subCommands),
  ]) {
    expect(command.args ?? {}).not.toHaveProperty("openDocumentId");
  }
  expect(script.subCommands.execute.args).toHaveProperty("documentKey");
  expect(host.subCommands.call.args).toHaveProperty("documentKey");
});

test.each([
  ["two open documents share the key", [row("s"), row("other")], /ambiguous/],
  ["the roster row has no fence yet", [row("s", false)], /no fence yet/],
  ["no open document has the key", [{ ...row("s"), openDocuments: [] }], /document-closed/],
])("pea script execute refuses before admission when %s", async (_name, sessions, message) => {
  const host = await fixtureHost(sessions);
  await expect(host.execute("--document-key", key)).rejects.toThrow(message);
  expect(host.admitted).toHaveLength(0);
});

test("the CLI constrains an ambiguous key to the explicitly named session", async () => {
  const host = await fixtureHost([row("s"), row("other")]);
  await host.execute("--document-key", key, "--bridge-session-id", "other");
  expect(host.admitted[0]?.target).toEqual({ kind: "document", key, fence, session: "other" });
  await expect(
    host.execute("--document-key", key, "--bridge-session-id", "closed"),
  ).rejects.toThrow(/document-closed/);
  expect(host.admitted).toHaveLength(1);
});
