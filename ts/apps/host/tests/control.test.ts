import { type Caller, type DocumentActTarget } from "@pe/agent-contracts";
import {
  HOST_CONTEXT_HEADER,
  HOST_RUNTIME_SERVICE_HEADER,
  productPathNames,
} from "@pe/host-contracts/contracts";
import { currentDiagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";
import { hostContextTokenPath } from "@pe/host-contracts/service-identity";
import { Refused } from "@pe/host-internal/refused";
import { admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import {
  admitCrossing,
  admitScript,
  assertRunAdmission,
  bindControl,
  bindT3Runs,
  callerOf,
  mintBrowserContext,
  mintPageDoor,
  mintPageLoad,
  mintT3RunContext,
  originOf,
  pageLoadOf,
  readsOnly,
  type T3McpSession,
  type T3RunLifecycleEvent,
  validateFootprintCaller,
  writeTerminalContext,
} from "../src/control.ts";
import { testRegistry } from "./effect-test.ts";
import { hostOwnership } from "../src/host-ownership.ts";

const docA: DocumentActTarget = {
  key: fixtureDocumentKey("document-a"),
  fence: fixtureFence({ incarnationId: "S1", openId: "A" }),
};
// The same saved Address open in a second Revit: a different lifetime.
const docB: DocumentActTarget = {
  key: fixtureDocumentKey("document-b"),
  fence: fixtureFence({ incarnationId: "S2", openId: "B" }),
};
const pea: Caller = { kind: "pea", context: "c1", thread: "t1" };
const act = (target: DocumentActTarget) => ({ kind: "document" as const, ...target });

test("Pea scripts do not borrow authority from thread targets; their target is their footprint", () => {
  bind(acquiredCopy);
  expect(admitScript(pea, docA, "/actions", false)).toEqual([{ kind: "document", key: docA.key }]);
  expect(admitScript(pea, docA, "/actions", true)).toEqual([]);
});

test("a named document without a fence can admit a read-only script", () => {
  expect(admitScript(pea, { key: docA.key }, "/actions", true)).toEqual([]);
});

test("human and Pea script writes both require a document fence", () => {
  const human: Caller = { kind: "human", via: "local" };
  for (const caller of [human, pea]) {
    expect(refusal(() => admitScript(caller, { key: docA.key }, "/actions", false))).toBe(
      "grant.required",
    );
  }
});

// D14: a second open document blocked every pinned Page's script with script.ungranted-documents.
// Native code fences a run to its target (RevitScriptExecutionService SiblingFence), so the target
// is the whole footprint and no other open document is asked about. Mutant, run red once
// (2026-11-14): widen `admitScript`'s effect back to the process, `{ kind: "session", session:
// target.session }`, which is what authority over every open document meant.
test("a script needs authority over its target alone, whatever else is open beside it", () => {
  bind();
  // The second document open in the same Revit: nobody granted it to anyone.
  const sibling: DocumentActTarget = {
    key: fixtureDocumentKey("sibling"),
    fence: fixtureFence({ incarnationId: "S1", openId: "sibling" }),
  };
  const device: Caller = { kind: "external-mcp", context: "m", label: "MCP", device: "d1" };
  const minted = mintPageDoor("page:@pages/pin", "/pages/pin/act");
  try {
    const identity = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: reveal(minted.token) });
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    for (const caller of [identity.caller]) {
      const footprint = admitScript(caller, docA, "/actions", false);
      expect(footprint).toEqual([{ kind: "document", key: docA.key }]);
      // The journal's own check of the footprint it was handed, before dispatch.
      expect(() => validateFootprintCaller(caller, footprint, act(docA))).not.toThrow();
      expect(refusal(() => validateFootprintCaller(caller, footprint, act(sibling)))).toBe(
        "grant.required",
      );
    }
    expect(admitScript(identity.caller, docA, "/actions", true)).toEqual([]);
    expect(admitScript(identity.caller, sibling, "/actions", true)).toEqual([]);
    // A paired device's ReadOnly run on the document it names is a read, as Pea's is (ADR 0062).
    expect(admitScript(device, docA, "/actions", true)).toEqual([]);
  } finally {
    minted.retire();
  }
});
/** Pea acquired one copy in Revit "P"; a user document opened there later is not acquired. */
const acquiredCopy = (ref: DocumentActTarget) =>
  ref.fence.incarnationId === "P" && ref.fence.openId === "copy" ? "acq-copy" : null;

// Contract C1: native runs a Pod entrypoint that names no mode in the mode pod.json declares, which
// may write, so the host calls it a read only when the run says ReadOnly. Mutant, run red once:
// restore `(permissionMode ?? "ReadOnly") === "ReadOnly"` for every run (the fourth line fails: a
// declared WriteTransaction entrypoint would cross as a consented read).
test("a script run is a read only when its mode is known to be ReadOnly", () => {
  expect(readsOnly("scripting.execute", {})).toBe(true);
  expect(readsOnly("scripting.execute", { scriptContent: "Result(1);" })).toBe(true);
  expect(
    readsOnly("scripting.execute", { sourcePath: "src/A.cs", permissionMode: "ReadOnly" }),
  ).toBe(true);
  expect(readsOnly("scripting.execute", { sourcePath: "src/A.cs" })).toBe(false);
  expect(
    readsOnly("scripting.execute", { scriptContent: "x", permissionMode: "NoTransaction" }),
  ).toBe(false);
  expect(readsOnly("revit.context.summary", { permissionMode: "ReadOnly" })).toBe(false);
});

test("Pea capability stays independent of thread targets", () => {
  bind();
  expect(admitCrossing(pea, { kind: "document", key: docA.key }, "/actions")).toBeNull();
  expect(admitCrossing(pea, { kind: "document", key: docB.key }, "/actions")).toBeNull();
  expect(admitCrossing(pea, { kind: "session", session: "S2" }, "/actions")).toBeNull();
  expect(admitCrossing(pea, { kind: "document", key: docA.key }, "/actions")).toBeNull();
});

const bind = (acquired: (ref: DocumentActTarget) => string | null = () => null) =>
  bindControl({
    acquired,
    acquiredSession: (session) => (acquired === acquiredCopy && session === "P" ? "acq-P" : null),
  });
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof Refused) return error.refusal.code;
    throw error;
  }
  return "admitted";
};

afterEach(() => {
  bindControl({
    runs: undefined,
    acquired: () => null,
    acquiredSession: () => null,
  });
});

/**
 * Acceptance R4d: surviving Revit spawned an attach host while a replacement host started; the
 * first retired and removed the shared `.context` the settled host had written, so the owner's
 * CLI could no longer act as human. A host removes the file only while it still holds its token.
 */
test("a retiring host leaves the terminal context another host wrote since", async () => {
  const home = await mkdtemp(join(tmpdir(), "pe-terminal-context-"));
  const prior = process.env[productPathNames.productHomeVariable];
  process.env[productPathNames.productHomeVariable] = home;
  try {
    const path = hostContextTokenPath(hostOwnership.rootPath, "host-dev");
    const first = writeTerminalContext("host-dev");
    const settled = writeTerminalContext("host-dev");
    const token = readFileSync(path, "utf8");
    first.retire();
    expect(readFileSync(path, "utf8")).toBe(token);
    expect(callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: token })).toEqual({
      caller: { kind: "human", via: "cli" },
    });
    settled.retire();
    expect(existsSync(path)).toBe(false);
  } finally {
    if (prior === undefined) delete process.env[productPathNames.productHomeVariable];
    else process.env[productPathNames.productHomeVariable] = prior;
    await rm(home, { recursive: true, force: true });
  }
});

test("a T3 turn's Pea caller is built per request, and Pe mints no token for it", () => {
  const run = { thread: "t1", turn: "r1" };
  const root = { thread: "t0", turn: "r0" };
  const before = currentDiagnosticSecrets().size;
  const caller = mintT3RunContext({ kind: "pea", run, root });
  expect(caller).toEqual({ kind: "pea", context: "t3:t1:r1", thread: "t1", run, root });
  expect(Object.isFrozen(caller) && Object.isFrozen(caller.run)).toBe(true);
  // No second bearer: T3's per-thread bearer is the credential and nothing new is revealed.
  expect(currentDiagnosticSecrets().size).toBe(before);
  expect(originOf(caller)).toMatchObject({ run, root });
});

/** The T3 seam as Pe sees it: a bearer names a thread's live turn; Stop and turn end arrive. */
const t3Seam = () => {
  const sessions = new Map<string, T3McpSession>();
  let emit: (event: T3RunLifecycleEvent) => void = () => {};
  const resolve = bindT3Runs({
    resolveMcpSession: async (bearer) => sessions.get(bearer),
    onRunLifecycle: (cb) => void (emit = cb),
  });
  return { sessions, emit: (event: T3RunLifecycleEvent) => emit(event), resolve };
};
const admission = (caller: Caller | undefined) =>
  refusal(() => assertRunAdmission(originOf(caller!)));

test("a T3 Stop closes the turn's run before a racing write, and a subagent stops with its root", async () => {
  const runs = testRegistry();
  bindControl({ runs });
  const { sessions, emit, resolve } = t3Seam();
  const root = { thread: "T", turn: "R1" };
  const child = { thread: "S", turn: "C1" };
  sessions.set("root-bearer", { ...root, stopRequested: false, ancestors: [] });
  sessions.set("child-bearer", { ...child, stopRequested: false, ancestors: [root] });
  expect(await resolve("nobody")).toBeUndefined();

  const parent = await resolve("root-bearer");
  const sub = await resolve("child-bearer");
  expect(parent).toMatchObject({ kind: "pea", thread: "T", run: root, root });
  expect(sub).toMatchObject({ kind: "pea", thread: "S", run: child, root });
  expect(admission(parent)).toBe("admitted");
  expect(admission(sub)).toBe("admitted");

  // Stop on the root arrives synchronously: both writes racing it are refused, never half-applied.
  emit({ type: "stop-requested", ...root });
  expect(admission(parent)).toBe("run.closed");
  expect(admission(sub)).toBe("run.closed");
  expect(() => runs.checkpoint(originOf(sub!))).toThrow(/run\.stopped/);
});

test("a T3 turn that ends closes its run; between turns Pea has no run to write under", async () => {
  const runs = testRegistry();
  bindControl({ runs });
  const { sessions, emit, resolve } = t3Seam();
  const turn = { thread: "T", turn: "R1" };
  sessions.set("bearer", { ...turn, stopRequested: false, ancestors: [] });
  const live = await resolve("bearer");
  expect(admission(live)).toBe("admitted");
  emit({ type: "ended", ...turn, reason: "completed" });
  expect(admission(live)).toBe("run.closed");
  // The thread's next turn is the bearer's live turn now; the old one stays closed.
  sessions.set("bearer", { thread: "T", turn: "R2", stopRequested: false, ancestors: [] });
  expect(admission(await resolve("bearer"))).toBe("admitted");
  expect(admission(live)).toBe("run.closed");
  sessions.set("bearer", { thread: "T", turn: null, stopRequested: false, ancestors: [] });
  const idle = await resolve("bearer");
  expect(idle).toEqual({ kind: "pea", context: "t3:T", thread: "T" });
  expect(admission(idle)).toBe("run.none");
  // A turn T3 already marked stopped is never admitted, even if Pe hears it first by resolution.
  sessions.set("bearer", { thread: "T", turn: "R3", stopRequested: true, ancestors: [] });
  expect(admission(await resolve("bearer"))).toBe("run.closed");
});

test("a page native read keeps only its minted door through request admission", () => {
  bind();
  const minted = mintPageDoor("page:@pages/pin", "/pages/pin/act");
  try {
    const transport = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: reveal(minted.token) });
    if ("refusal" in transport) throw Error(transport.refusal.detail);
    const identity = admittedRequestIdentity(transport.caller, {});
    expect(identity.caller).toBe(transport.caller);
    expect(Object.isFrozen(identity.caller)).toBe(true);
    expect(Reflect.set(transport.caller, "page", "page:@pages/other")).toBe(false);
    expect(originOf(identity.caller).caller).toEqual({ kind: "page", page: "page:@pages/pin" });
    expect(JSON.stringify(originOf(identity.caller))).not.toContain(reveal(minted.token));
    expect(admitCrossing(identity.caller, act(docA), "/call", true)).toBeNull();
    const unminted = admittedRequestIdentity({ kind: "page", page: "page:@pages/pin" }, {});
    expect(refusal(() => admitCrossing(unminted.caller, act(docA), "/call", true))).toBe(
      "page.use-page-door",
    );
    minted.retire();
    expect(() => admitCrossing(identity.caller, act(docA), "/call", true)).toThrow(Refused);
  } finally {
    minted.retire();
  }
});

test("request admission preserves a human caller's native authority", () => {
  bind();
  const caller: Caller = { kind: "human", via: "local" };
  const identity = admittedRequestIdentity(caller, {});
  expect(identity.caller).toBe(caller);
  expect(Object.isFrozen(caller)).toBe(true);
  expect(
    admitCrossing(identity.caller, { kind: "document", key: docA.key }, "/call", true),
  ).toEqual({
    kind: "human",
  });
});

test("one thousand refused caller headers leave the credential inventory unchanged", () => {
  const before = currentDiagnosticSecrets().size;
  for (let i = 0; i < 1_000; i++) {
    expect(
      callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: `fixture-refused-context-${i}` }),
    ).toMatchObject({ refusal: { code: "context.unknown" } });
  }
  expect(currentDiagnosticSecrets().size).toBe(before);
});

test("retiring one thousand Page requests releases their credentials", () => {
  const before = currentDiagnosticSecrets().size;
  for (let i = 0; i < 1_000; i++) {
    const request = mintPageDoor("page:@pages/fixture", "/pages/fixture/act");
    expect(currentDiagnosticSecrets().has(reveal(request.token))).toBe(true);
    request.retire();
  }
  expect(currentDiagnosticSecrets().size).toBe(before);
});

test("browser navigations without a presented cookie leave no registered credentials", () => {
  const before = currentDiagnosticSecrets().size;
  for (let i = 0; i < 1_100; i++) mintBrowserContext({ kind: "local" });
  expect(currentDiagnosticSecrets().size).toBe(before);
});

test("a presented browser cookie masks only until its context expires", () => {
  vi.useFakeTimers();
  try {
    const principal = { kind: "local" } as const;
    const [cookie] = mintBrowserContext(principal).split(";", 1);
    if (!cookie) throw new Error("Missing fixture cookie");
    const value = cookie.slice(cookie.indexOf("=") + 1);
    const headers = {
      cookie,
      "sec-fetch-site": "same-origin",
      referer: "http://fixture/pea",
      [HOST_RUNTIME_SERVICE_HEADER]: hostOwnership.serviceName,
    };
    expect(currentDiagnosticSecrets().has(value)).toBe(false);
    expect(callerOf(principal, headers)).toEqual({ caller: { kind: "human", via: "local" } });
    expect(currentDiagnosticSecrets().has(value)).toBe(true);
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(currentDiagnosticSecrets().has(value)).toBe(false);
    expect(callerOf(principal, headers)).toEqual({ caller: { kind: "anonymous" } });
  } finally {
    vi.useRealTimers();
  }
});

test("an expired Page load releases its credential as well as its authority", () => {
  const now = Date.now();
  const token = mintPageLoad("page:@pages/fixture", null, now);
  const value = reveal(token);
  expect(currentDiagnosticSecrets().has(value)).toBe(true);
  expect(pageLoadOf(token, now + 24 * 60 * 60_000)).toBeNull();
  expect(currentDiagnosticSecrets().has(value)).toBe(false);
});
