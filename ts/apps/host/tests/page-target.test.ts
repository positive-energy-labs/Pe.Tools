import { existsSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { actionAdmissionSchema, type Caller, type DocumentKey } from "@pe/agent-contracts";
import { httpRoutes } from "@pe/agent-contracts/pe-api";
import { HOST_CONTEXT_HEADER, HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/contracts";
import { CommandRejected } from "@pe/host-internal/command-executor";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import {
  admitCrossing,
  admitRequest,
  admitScript,
  bindControl,
  callerOf,
  mintContext,
  readsOnly,
  retireContext,
} from "../src/control.ts";
import { guardSave } from "../src/guards.ts";
import { scratchPageDescriptors } from "../src/page-libraries.ts";
import { createPagesHandler, type LiveSession, type PageLive } from "../src/pages-route.ts";
import { asCaller } from "./callers.ts";

/*
 * ADR 0062: a Page is a tool, and its document is in its address. One Page names a document per
 * request, is admitted as Pea is, and keeps only the held acts of ADR 0038/0052.
 */
const page = { kind: "page", page: "page:@pages/probe" } as const;
type Open = { session: string; openId: string; key: DocumentKey };
const open = (session: string, openId: string): Open => ({
  session,
  openId,
  key: fixtureDocumentKey(`${session}/${openId}`),
});
const first = open("a", "first");
const second = open("b", "second");
const fenceOf = (doc: Open) => fixtureFence({ incarnationId: doc.session, openId: doc.openId });
const inventory = (doc: Open, key = doc.key): LiveSession => ({
  session: doc.session,
  documents: [
    {
      openId: doc.openId,
      key,
      fence: fenceOf(doc),
      title: doc.openId,
      isFamilyDocument: false,
      isActive: true,
    },
  ],
});
/** What pe.js sends for an act: the address's key and the opening it read (pe.documentAct). */
const actOn = (doc: Open) => ({
  target: doc.key,
  expectedDocument: { key: doc.key, fence: fenceOf(doc) },
});

async function fixture(sessions = [inventory(first), inventory(second)]) {
  const root = await mkdtemp(join(tmpdir(), "pe-page-target-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const pageDir = join(root, "Pages", "probe");
  const state = join(root, "state", "Pages");
  await mkdir(pageDir, { recursive: true });
  await writeFile(join(pageDir, "index.html"), "<title>Probe</title>");
  bindControl({ acquired: () => null, acquiredSession: () => null });
  const forwarded: { path: string; headers: Record<string, string>; body: unknown }[] = [];
  const live: PageLive = {
    sessions: async () => sessions,
    forward: async (path, headers, body) => {
      forwarded.push({ path, headers, body });
      const identity = callerOf({ kind: "local" }, headers);
      if ("refusal" in identity) throw Error(identity.refusal.detail);
      const { caller } = identity;
      if (path === "/call") return Response.json({ caller });
      const { target, key, input } = actionAdmissionSchema.parse(body);
      const readOnly = readsOnly(key, input);
      const basis = admitCrossing(caller, target, path, readOnly);
      if (target.kind !== "document") return Response.json({ caller, target, basis });
      if (key === "instances.save") {
        try {
          guardSave(caller, input.to === "central" ? "central" : "self", {
            key: target.key,
            title: target.key,
            isFamily: false,
          });
        } catch (error) {
          if (!(error instanceof CommandRejected)) throw error;
          return Response.json({ caller, refusal: error.refusal }, { status: 409 });
        }
      }
      const footprint =
        key === "scripting.execute" ? admitScript(caller, target, path, readOnly) : undefined;
      return Response.json({ caller, target, basis, footprint });
    },
  };
  const handle = createPagesHandler(
    join(root, "Pages"),
    undefined,
    live,
    undefined,
    stateFixture(state),
  );
  const request = (caller: Caller, path: string, body: unknown) =>
    asCaller(
      caller,
      handle,
    )(new Request(`http://host${path}`, { method: "POST", body: JSON.stringify(body) }));
  const send = (verb: "call" | "act", body: unknown, caller: Caller = page) =>
    request(caller, `/pages/probe/${verb}`, body);
  return { send, request, forwarded, state };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

test("one Page writes two documents with no grant, pin, acquisition or binding file", async () => {
  const f = await fixture();
  for (const doc of [first, second]) {
    const response = await f.send("act", { key: "revit.context.lens", ...actOn(doc) });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      caller: page,
      target: { kind: "document", key: doc.key, fence: fenceOf(doc) },
      basis: null,
    });
  }
  expect(f.forwarded.map(({ path }) => path)).toEqual(["/actions", "/actions"]);
  expect(existsSync(join(f.state, "probe", "binding.json"))).toBe(false);
});

test("a document act that names no opening it read is refused stale, and nothing crosses", async () => {
  const f = await fixture();
  const response = await f.send("act", { key: "revit.context.lens", target: first.key });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ refusal: { code: "stale-fence" } });
  const reopened = await f.send("act", {
    key: "revit.context.lens",
    target: first.key,
    expectedDocument: { key: first.key, fence: fixtureFence({ openId: "earlier" }) },
  });
  expect(await reopened.json()).toMatchObject({ refusal: { code: "stale-fence" } });
  expect(f.forwarded).toEqual([]);
});

test("a targeted Page ReadOnly script has no write footprint", async () => {
  const f = await fixture();
  const response = await f.send("act", {
    key: "scripting.execute",
    ...actOn(first),
    input: { permissionMode: "ReadOnly", scriptContent: "Result(1);" },
  });
  expect(await response.json()).toMatchObject({
    target: { kind: "document", key: first.key },
    footprint: [],
  });
});

test("no target forwards no document header and uses a host action target", async () => {
  const f = await fixture();
  const call = await f.send("call", { key: "bridge.sessions.list" });
  expect(await call.json()).toEqual({ caller: page });
  expect(f.forwarded[0]).toMatchObject({ path: "/call", body: { key: "bridge.sessions.list" } });
  expect(f.forwarded[0]!.headers[HOST_RPC_DOCUMENT_KEY_HEADER]).toBeUndefined();
  const act = await f.send("act", { key: "test.host" });
  expect(await act.json()).toMatchObject({ caller: page, target: { kind: "host" }, basis: null });
});

const outsiders: [Caller, string][] = [
  [{ kind: "anonymous" }, "context.missing"],
  [{ kind: "service", service: "sdk" }, "grant.context-cannot-hold"],
];
test.each(outsiders)(
  "the Page door refuses a %o caller before forwarding",
  async (caller, code) => {
    const f = await fixture();
    const response = await f.send("act", { key: "revit.context.lens", ...actOn(first) }, caller);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ refusal: { code } });
    expect(f.forwarded).toEqual([]);
  },
);

test("a paired device enters the Page door as Pea does, and the Page is the forwarded principal", async () => {
  const f = await fixture();
  const device: Caller = { kind: "external-mcp", context: "c", label: "Laptop", device: "d" };
  const response = await f.send("act", { key: "revit.context.lens", ...actOn(first) }, device);
  expect(await response.json()).toMatchObject({ caller: page, basis: null });
});

test("a Pea token enters the Page door and the path supplies the forwarded principal", async () => {
  const f = await fixture();
  const token = mintContext({ kind: "pea", thread: "any-thread" });
  try {
    const identity = callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: token });
    if ("refusal" in identity) throw Error(identity.refusal.detail);
    expect(identity.caller.kind).toBe("pea");
    admitRequest(identity.caller, httpRoutes["page.act"].permission, "/pages/probe/act");
    const response = await f.send(
      "act",
      { key: "revit.context.lens", ...actOn(first) },
      identity.caller,
    );
    expect(await response.json()).toMatchObject({ caller: page, basis: null });
  } finally {
    retireContext(token);
  }
});

test.each(["self", "central"] as const)(
  "the forwarded Page principal still holds project save %s",
  async (to) => {
    const f = await fixture();
    const response = await f.send("act", { key: "instances.save", ...actOn(first), input: { to } });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      caller: page,
      refusal: {
        kind: "held",
        act: to === "central" ? "synchronize" : "overwrite-or-discard",
        identity: { documentKey: first.key },
      },
    });
  },
);

test("malformed, closed and ambiguous target keys never forward", async () => {
  const f = await fixture([inventory(first), inventory(second, first.key)]);
  const call = (target: string) => f.send("call", { key: "revit.context.summary", target });
  expect((await call("")).status).toBe(400);
  const closed = await call(fixtureDocumentKey("c/closed"));
  expect(closed.status).toBe(409);
  expect(await closed.json()).toMatchObject({ resolution: { reason: "document-closed" } });
  const ambiguous = await call(first.key);
  expect(ambiguous.status).toBe(409);
  expect(await ambiguous.json()).toMatchObject({ resolution: { reason: "ambiguous" } });
  expect(f.forwarded).toEqual([]);
});

test("two Places of one Page share one log, each row stamped with its Place's document", async () => {
  const f = await fixture();
  const append = (target: string | null, event: object) =>
    f.request(
      page,
      `/pages/probe/events${target ? `?target=${encodeURIComponent(target)}` : ""}`,
      event,
    );
  expect(await (await append(first.key, { type: "note", n: 1 })).json()).toMatchObject({
    seq: 1,
    document: first.key,
  });
  expect(await (await append(second.key, { type: "note", n: 2 })).json()).toMatchObject({
    seq: 2,
    document: second.key,
  });
  expect(await (await append(null, { type: "note", n: 3 })).json()).toMatchObject({
    seq: 3,
    document: null,
  });
});

test.each([
  // Mutant, run red once (2026-11-30): the old regex misses the reversed attribute order.
  ["reordered attributes", "family", '<meta content="family" name="pe-needs">'],
  // Mutant, run red once (2026-11-30): the old regex reads a declaration inside a comment.
  ["a commented declaration", "none", '<!-- <meta name="pe-needs" content="family"> -->'],
  // Baseline passed (2026-11-30): a title alone has no declaration.
  ["only a title", "none", "<title>Plain</title>"],
])("a Page with %s declares %s", async (_scenario, expected, html) => {
  const root = await mkdtemp(join(tmpdir(), "pe-page-needs-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "probe"));
  await writeFile(join(root, "probe", "index.html"), html);
  expect((await scratchPageDescriptors(root)).map((page) => page.needs)).toEqual([expected]);
});

test("a Page declares what it needs; a misspelt need asks for a document", async () => {
  const root = await mkdtemp(join(tmpdir(), "pe-page-needs-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const declared: Record<string, string> = {
    doc: '<meta name="pe-needs" content="document">',
    proj: "<meta name='pe-needs' content=' project '>",
    fam: '<META NAME="PE-NEEDS" CONTENT="FaMiLy">',
    none: '<meta name="pe-needs" content="none">',
    typo: '<meta name="pe-needs" content="famly">',
  };
  for (const [slug, html] of Object.entries(declared)) {
    await mkdir(join(root, slug), { recursive: true });
    await writeFile(join(root, slug, "index.html"), html);
  }
  const needs = Object.fromEntries(
    (await scratchPageDescriptors(root)).map((page) => [page.slug, page.needs]),
  );
  expect(needs).toEqual({
    doc: "document",
    proj: "project",
    fam: "family",
    none: "none",
    typo: "document",
  });
});
