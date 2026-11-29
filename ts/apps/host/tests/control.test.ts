import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { afterEach, expect, test } from "vite-plus/test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyThreadHead,
  address,
  type Caller,
  type DocumentActTarget,
  type ThreadHead,
} from "@pe/agent-contracts";
import {
  admitCrossing,
  originOf,
  bindControl,
  callerOf,
  live,
  admitScript,
  mintPageDoor,
  consentedRead,
  readsOnly,
  validateFootprintCaller,
  writeTerminalContext,
} from "../src/control.ts";
import { Refused } from "@pe/host-internal/refused";
import { HOST_CONTEXT_HEADER, productPathNames } from "@pe/host-contracts/contracts";
import { hostContextTokenPath } from "@pe/host-contracts/service-identity";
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

/** A head whose targets a human added at `revision`. */
const headWith = (lifetimes: DocumentActTarget[], revision = 3): ThreadHead => ({
  targets: lifetimes.map((ref) => ({
    request: { kind: "document", key: ref.key },
    admission: { lifetime: ref, revision, at: "2026-10-12T12:00:00.000Z", via: "local" },
  })),
  revision,
});

test("Pea scripts do not borrow authority from thread targets; their target is their footprint", () => {
  bind(acquiredCopy);
  heads.t1 = headWith([docA]);
  expect(admitScript(pea, docA, "/actions", false)).toEqual([{ kind: "document", key: docA.key }]);
  expect(admitScript(pea, docA, "/actions", true)).toEqual([]);
});

// D14: a second open document blocked every pinned Page's script with script.ungranted-documents.
// Native code fences a run to its target (RevitScriptExecutionService SiblingFence), so the target
// is the whole footprint and no other open document is asked about. Mutant, run red once
// (2026-11-14): widen `admitScript`'s effect back to the process, `{ kind: "session", session:
// target.session }`, which is what authority over every open document meant.
test("a script needs authority over its target alone, whatever else is open beside it", () => {
  bind();
  bindControl({ deviceThread: (device) => (device === "d1" ? "t1" : null) });
  heads.t1 = headWith([docA]);
  // The second document open in the same Revit: nobody granted it to anyone.
  const sibling: DocumentActTarget = {
    key: fixtureDocumentKey("sibling"),
    fence: fixtureFence({ incarnationId: "S1", openId: "sibling" }),
  };
  const device: Caller = { kind: "external-mcp", context: "m", label: "MCP", device: "d1" };
  const minted = mintPageDoor(
    "page:@pages/pin",
    { kind: "pinned", key: docA.key },
    "/pages/pin/act",
    true,
    docA,
  );
  try {
    const identity = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: minted.token });
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    for (const caller of [identity.caller, device]) {
      const footprint = admitScript(caller, docA, "/actions", false);
      expect(footprint).toEqual([{ kind: "document", key: docA.key }]);
      // The journal's own check of the footprint it was handed, before dispatch.
      expect(() => validateFootprintCaller(caller, footprint, act(docA))).not.toThrow();
      expect(refusal(() => validateFootprintCaller(caller, footprint, act(sibling)))).toBe(
        "grant.required",
      );
      // The fence is no grant: a run aimed at the sibling itself still needs authority over it.
      expect(refusal(() => admitScript(caller, sibling, "/actions", false))).toBe("grant.required");
    }
    // ADR 0043: the person's pin consents to a ReadOnly run on its own document, and only there.
    expect(admitScript(identity.caller, docA, "/actions", true)).toEqual([]);
    expect(refusal(() => admitScript(identity.caller, sibling, "/actions", true))).toBe(
      "grant.required",
    );
    // An external device's ReadOnly run stays a write.
    expect(admitScript(device, docA, "/actions", true)).toEqual([
      { kind: "document", key: docA.key },
    ]);
  } finally {
    minted.retire();
  }
});
let heads: Record<string, ThreadHead> = {};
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
  heads.t1 = headWith([docA]);
  expect(admitCrossing(pea, { kind: "document", key: docA.key }, "/actions")).toBeNull();
  expect(admitCrossing(pea, { kind: "document", key: docB.key }, "/actions")).toBeNull();
  expect(admitCrossing(pea, { kind: "session", session: "S2" }, "/actions")).toBeNull();
  heads.t1 = emptyThreadHead;
  expect(admitCrossing(pea, { kind: "document", key: docA.key }, "/actions")).toBeNull();
});

test("external device target removal revokes its own transport exception", async () => {
  bind();
  bindControl({ deviceThread: () => "t1" });
  heads.t1 = headWith([docA]);
  const external: Caller = { kind: "external-mcp", context: "m", label: "device", device: "d1" };
  const basis = admitCrossing(external, act(docA), "/actions");
  heads.t1 = emptyThreadHead;
  expect((await live(basis))?.refusal.code).toBe("grant.revoked");
});

test("an external MCP device writes only its thread's human-added targets", () => {
  bindControl({
    heads: (thread) => heads[thread] ?? emptyThreadHead,
    deviceThread: (device) => (device === "d1" ? "t1" : null),
  });
  heads.t1 = headWith([docA]);
  const mcp: Caller = { kind: "external-mcp", context: "m", label: "MCP", device: "d1" };
  expect(admitCrossing(mcp, act(docA), "/actions")).toMatchObject({
    kind: "grant",
    device: "d1",
  });
  expect(refusal(() => admitCrossing(mcp, act(docB), "/actions"))).toBe("grant.required");
});

test("a human Page pin consents only to the exact minted document lifetime", () => {
  bind();
  const minted = mintPageDoor(
    "page:@pages/pin",
    { kind: "pinned", key: docA.key },
    "/pages/pin/act",
    true,
    docA,
  );
  try {
    const identity = callerOf({ kind: "local" }, { "x-pe-context": minted.token });
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    expect(admitCrossing(identity.caller, act(docA), "/actions")).toEqual({
      kind: "person-pin",
      page: "page:@pages/pin",
      boundBy: "human",
      lifetime: docA,
    });
    expect(
      refusal(() =>
        admitCrossing(identity.caller, { kind: "document", key: docA.key }, "/actions"),
      ),
    ).toBe("grant.required");
    const reopened = { ...docA, fence: { ...docA.fence, openId: "A-again" } };
    expect(refusal(() => admitCrossing(identity.caller, act(reopened), "/actions"))).toBe(
      "grant.required",
    );
    expect(refusal(() => admitCrossing(identity.caller, act(docB), "/actions"))).toBe(
      "grant.required",
    );
    expect(consentedRead(identity.caller, "scripting.execute", {}, docA)).toBe(true);
    expect(consentedRead(identity.caller, "scripting.execute", {}, docB)).toBe(false);
    expect(
      consentedRead(
        identity.caller,
        "scripting.execute",
        { permissionMode: "WriteTransaction" },
        docA,
      ),
    ).toBe(false);
    expect(refusal(() => admitCrossing(identity.caller, act(docB), "/actions", true))).toBe(
      "grant.required",
    );
    // Even an acquisition elsewhere cannot widen this person's pin to another lifetime.
    bind((ref) => (ref.key === docB.key ? "acq-other" : null));
    expect(refusal(() => admitCrossing(identity.caller, act(docB), "/actions"))).toBe(
      "grant.required",
    );
  } finally {
    minted.retire();
  }
});
test("an agent Page pin cannot borrow a person's write consent", () => {
  bind();
  const minted = mintPageDoor(
    "page:@pages/pin",
    { kind: "pinned", key: docA.key },
    "/pages/pin/act",
    false,
    docA,
  );
  try {
    const identity = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: minted.token });
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    expect(
      refusal(() =>
        admitCrossing(identity.caller, { kind: "document", key: docA.key }, "/actions"),
      ),
    ).toBe("grant.required");
    bind(() => "acq-copy");
    // An acquisition is of one exact lifetime, so the act names its fence.
    expect(admitCrossing(identity.caller, { kind: "document", ...docA }, "/actions")).toMatchObject(
      { kind: "acquisition", id: "acq-copy" },
    );
  } finally {
    minted.retire();
  }
});
const bind = (acquired: (ref: DocumentActTarget) => string | null = () => null) =>
  bindControl({
    heads: (thread) => heads[thread] ?? emptyThreadHead,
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
  heads = {};
  bindControl({
    heads: null,
    acquired: () => null,
    acquiredSession: () => null,
    deviceThread: undefined,
  });
});

test("re-adding a target cannot revive an external device's older admission", async () => {
  bind();
  bindControl({ deviceThread: () => "t1" });
  heads.t1 = headWith([docA]);
  const external: Caller = { kind: "external-mcp", context: "m", label: "device", device: "d1" };
  const basis = admitCrossing(external, act(docA), "/actions");
  heads.t1 = headWith([docA], 5);
  expect((await live(basis))?.refusal.code).toBe("grant.revoked");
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

test("a page native read keeps only its minted door through request admission", () => {
  bind();
  const minted = mintPageDoor(
    "page:@pages/pin",
    {
      kind: "pinned",
      key: docA.key,
    },
    "/pages/pin/act",
    true,
    docA,
  );
  try {
    const transport = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: minted.token });
    if ("refusal" in transport) throw Error(transport.refusal.detail);
    const identity = admittedRequestIdentity(transport.caller, {});
    expect(identity.caller).toBe(transport.caller);
    expect(Object.isFrozen(identity.caller)).toBe(true);
    expect(Reflect.set(transport.caller, "page", "page:@pages/other")).toBe(false);
    expect(originOf(identity.caller).caller).toEqual({ kind: "page", page: "page:@pages/pin" });
    expect(JSON.stringify(originOf(identity.caller))).not.toContain(minted.token);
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
