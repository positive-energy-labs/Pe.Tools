import { normalizePeError } from "@pe/host-contracts/pe-api";
import { cli } from "gunshi";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { mkdtemp } from "../../../../tests/isolated-home/storage.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { PeaCliCommands } from "../../../../packages/mcps/src/pea/PeaCliCommands.ts";
import { fakeRuntimeHost } from "../../../../packages/mcps/tests/runtime-host-fixture.ts";
import { admitCrossing, callerOf } from "../../src/control.ts";
import { Refused } from "@pe/host-internal/refused";
import { fixtureNative } from "../fixture-native.ts";
import { actAs } from "../callers.ts";
import { canonicalDo } from "../canonical-do-fixture.mjs";
import { peRoutes } from "@pe/mcps/product-catalog";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";

/** The roster answer a stubbed host gives the CLI's key resolution (`bridge.sessions.list`). */
const rosterOf = (session: string, openId: string, key = fixtureDocumentKey("cli-document")) => ({
  key,
  response: () =>
    Response.json({
      sessions: [
        {
          sessionId: session,
          connected: true,
          openDocuments: [
            {
              openId,
              key,
              fence: fixtureFence({ openId }),
              title: "Fixture",
              isActive: true,
              isFamilyDocument: false,
            },
          ],
        },
      ],
    }),
});

test("pea script execute dispatches only to the named session when two sessions hold the key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-cli-readonly-open-"));
  const native = await fixtureNative(dir, "retained-script-Succeeded", "retained-host-ops-catalog");
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await native.close();
    await rm(dir, { recursive: true, force: true });
  });
  const socket = await native.connect();
  const duplicate = await native.connect({}, 43);
  native.reportTouched("scripting.execute", { kind: "none" });
  const post = native.actions();
  const base = fakeRuntimeHost();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/ops")
      return Response.json({
        bridgeSessionId: socket.target.session,
        operations: [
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
        ],
      });
    if (request.method === "POST" && new URL(request.url).pathname === "/actions") {
      const admission = await request.clone().json();
      expect(admission.target).toEqual({
        kind: "document",
        key: fixtureDocumentKey("C:/model.rvt"),
        fence: fixtureFence({ openId: socket.target.fence.openId }),
        session: socket.target.session,
      });
    }
    return post.request(request, { kind: "human", via: "cli" });
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const command = new PeaCliCommands({ hostBaseUrl: base }).scriptCommand();
  const args = [
    "execute",
    "--script-content",
    "WriteLine(1);",
    "--permission-mode",
    "ReadOnly",
    "--document-key",
    socket.target.key,
  ];
  const invoke = (...extra: string[]) =>
    cli([...args, ...extra], command, { subCommands: command.subCommands });
  await expect(invoke()).rejects.toThrow(/ambiguous/);
  await expect(invoke("--bridge-session-id", "closed")).rejects.toThrow(/document-closed/);
  await invoke("--bridge-session-id", socket.target.session);
  expect(socket.target.session).not.toBe(duplicate.target.session);
  const [receipt] = await native.journal.list();
  expect(receipt?.state, JSON.stringify(receipt)).toBe("succeeded");
  expect(native.calls.map(({ key }) => key)).toContain("scripting.execute");
});

test("CLI has no actor flag; no-context host and script writes get context.missing", async () => {
  const base = fakeRuntimeHost("http://127.0.0.1:9");
  const act = canonicalDo(base);
  vi.stubEnv("PE_CONTEXT", "");
  const posts: Record<string, unknown>[] = [];
  const roster = rosterOf("you", "a");
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/ops")
      return Response.json({
        bridgeSessionId: "you",
        operations: [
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
        ],
      });
    if (url.pathname === "/call") return roster.response();
    const identity = callerOf({ kind: "local" }, Object.fromEntries(new Headers(init?.headers)));
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    if (url.pathname === peRoutes["capabilities.act"].path)
      return actAs(identity.caller, () => act(new Request(input, init)));
    expect(url.pathname).toBe("/actions");
    const body = JSON.parse(await new Response(init?.body).text());
    posts.push(body);
    expect(body).not.toHaveProperty("actor");
    try {
      admitCrossing(identity.caller, body.target, "/actions");
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return normalizePeError(
        Response.json(
          { error: error.message, refusal: error.refusal, notDispatched: true },
          { status: 403 },
        ),
      );
    }
    throw Error("Anonymous write was admitted");
  });
  const commands = new PeaCliCommands({ hostBaseUrl: base });
  const host = commands.hostCommand();
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const disclosure = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const invoke = (args: string[]) => cli(args, host, { subCommands: host.subCommands });
    const call = host.subCommands.call;
    expect(call.args).not.toHaveProperty("actor");
    await invoke(["call", "--key", "scripting.execute", "--document-key", roster.key]);
    expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({
      kind: "refused",
      code: "context.missing",
    });
    const script = commands.scriptCommand();
    expect(script.subCommands.execute.args).not.toHaveProperty("actor");
    await expect(
      cli(["execute", "--script-content", "WriteLine(1);", "--document-key", roster.key], script, {
        subCommands: script.subCommands,
      }),
    ).rejects.toMatchObject({ refusal: { code: "context.missing" } });
    expect(posts).toHaveLength(2);
  } finally {
    output.mockRestore();
    disclosure.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("pea host call reaches a declared HTTP route through the principal-carrying client", async () => {
  const base = fakeRuntimeHost("http://127.0.0.1:9");
  vi.stubEnv("PE_CONTEXT", "cli-context");
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("x-pe-context")).toBe("cli-context");
    return Response.json([]);
  });
  vi.stubGlobal("fetch", fetch);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const host = new PeaCliCommands({ hostBaseUrl: base }).hostCommand();
    await cli(["call", "--key", "http:plugins.list"], host, { subCommands: host.subCommands });
    expect(fetch.mock.calls[0]?.[0]).toBe(`${base}/pe/plugins`);
    expect(output).toHaveBeenCalledWith("[]");
    await expect(
      cli(["call", "--key", "http:missing"], host, { subCommands: host.subCommands }),
    ).rejects.toThrow("Unknown declared route");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    output.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test.each([
  { json: false, status: "PolicyRejected", count: 1 },
  { json: true, status: "PolicyRejected", count: 69 },
])(
  "script CLI retains dispatched diagnostics ($status, json=$json)",
  async ({ json, status, count }) => {
    const originalExitCode = process.exitCode;
    const base = fakeRuntimeHost("http://127.0.0.1:19998");
    const native = {
      status,
      executionId: "5f894ab15210479c8202297e93ac7c8a",
      diagnostics: [
        {
          stage: "policy",
          severity: "Error",
          source: "TargetRepair.cs",
          message:
            "WriteTransaction scripts may not create their own Revit transactions; the host owns the transaction.",
        },
      ],
    };
    const policyError = native.diagnostics[0]!;
    native.diagnostics = Array.from({ length: count }, () => policyError);
    if (count === 69)
      native.diagnostics = [
        ...Array.from({ length: 65 }, (_, i) => ({
          stage: "resolve",
          severity: "Info",
          source: "references",
          message: `reference ${i}`,
        })),
        { ...policyError, severity: "Warning", message: "first warning" },
        policyError,
        { ...policyError, severity: "Warning", message: "second warning" },
        { ...policyError, message: "second error" },
      ];
    const calls: string[] = [];
    const roster = rosterOf("fixture-session", "fixture-open");
    let actionId: string | undefined;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // The roster read that resolves the key is the one /call; the script itself never takes it.
      if (url.pathname === "/call" && String(init?.body).includes("bridge.sessions.list"))
        return roster.response();
      calls.push(url.pathname);
      if (url.pathname === "/ops")
        return Response.json({
          bridgeSessionId: "fixture-session",
          operations: [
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
          ],
        });
      expect(url.pathname).toBe("/actions");
      const admission = JSON.parse(await new Response(init?.body).text());
      actionId = admission.id;
      return Response.json({
        id: admission.id,
        key: admission.key,
        caller: { kind: "anonymous" },
        basis: null,
        target: admission.target,
        input: admission.input,
        steps: [],
        prepared: { state: "ready", value: { sourceBundle: "MUST NOT PRINT" } },
        recovery: [],
        startedAt: "2026-10-15T00:00:00Z",
        state: "failed",
        status: 422,
        error: `Script execution ${status}`,
        evidence: {
          result: {
            ...native,
            data: { assembly: "MUST NOT PRINT" },
            sourceBundle: "MUST NOT PRINT",
          },
        },
      });
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const command = new PeaCliCommands({ hostBaseUrl: base }).scriptCommand();
    try {
      process.exitCode = 0;
      const invoke = () =>
        cli(
          [
            "execute",
            "--script-content",
            "using var tx = new Transaction(doc);",
            "--permission-mode",
            "WriteTransaction",
            "--document-key",
            roster.key,
            ...(json ? ["--json"] : []),
          ],
          command,
          { subCommands: command.subCommands },
        );
      if (json) {
        await invoke();
        expect(stdout).toHaveBeenCalledTimes(1);
        const outcome = JSON.parse(String(stdout.mock.calls[0]![0]));
        expect(outcome).toMatchObject({
          actionId,
          state: "failed",
          status: 422,
          evidence: {
            result: {
              ...native,
              diagnostics:
                count === 69
                  ? [
                      native.diagnostics[66],
                      native.diagnostics[68],
                      native.diagnostics[65],
                      native.diagnostics[67],
                      ...native.diagnostics.slice(0, 60),
                    ]
                  : native.diagnostics.slice(0, 64),
            },
          },
        });
        if (count > 64)
          expect(outcome.evidence.result).toMatchObject({
            diagnosticsTotal: count,
            diagnosticsTruncated: true,
          });
        else expect(outcome.evidence.result).not.toHaveProperty("diagnosticsTruncated");
        expect(outcome.error).toContain(`Script execution ${status}`);
        expect(outcome).not.toHaveProperty("request");
        expect(JSON.stringify(outcome)).not.toContain("MUST NOT PRINT");
        expect(process.exitCode).toBe(1);
      } else {
        await expect(invoke()).rejects.toThrow(/: failed: Script execution PolicyRejected/);
        expect(stdout).not.toHaveBeenCalled();
      }
      expect(calls.filter((path) => path === "/actions")).toHaveLength(1);
      expect(calls).not.toContain("/call");
    } finally {
      process.exitCode = originalExitCode;
      stdout.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  },
);
