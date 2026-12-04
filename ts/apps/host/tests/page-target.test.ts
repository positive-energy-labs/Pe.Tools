import { currentDiagnosticSecrets } from "@pe/host-contracts/credential-read";
import { findCredential, reveal } from "@pe/host-contracts/credential-read";
import { existsSync } from "node:fs";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  actionReceiptSchema,
  capabilityActRequestSchema,
  type Caller,
  type DocumentKey,
} from "@pe/agent-contracts";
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
  originOf,
  pagePressOf,
  mintContext as registeredMintContext,
  readsOnly,
  retireContext,
} from "../src/control.ts";
function retireContextFromHeader(header: string) {
  const token = findCredential(header);
  if (token) retireContext(token);
}
const mintContext = (...args: Parameters<typeof registeredMintContext>) =>
  reveal(registeredMintContext(...args));
import { guardSave } from "../src/guards.ts";
import { scratchPageDescriptors } from "../src/page-libraries.ts";
import { createPagesHandler, type LiveSession, type PageLive } from "../src/pages-route.ts";
import { asCaller, human } from "./callers.ts";
import { nativeViews, nativeViewHeader, type NativeViews } from "../src/page-native-view.ts";
import { testRegistry } from "./effect-test.ts";

/*
 * ADR 0062: a Page is a tool, and its document is in its address. A Page's own request works on
 * the document its load names; a person, Pea or a paired device names one per call. Each is
 * admitted as Pea is, and keeps only the held acts of ADR 0038/0052.
 */
/** The principal the door forwards: the Page, with no load (it never reaches a door itself). */
const page = { kind: "page", page: "page:@pages/probe" } as const;
/** The Page's own browser request, carrying the load the host minted for one served address. */
const loadedOn = (doc: { key: DocumentKey } | null, expiresAt = Date.now() + 60_000): Caller => ({
  ...page,
  load: { document: doc?.key ?? null, expiresAt },
});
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
/** What pe.js sends for an act: the opening it read (pe.documentAct), never a target. */
const actOn = (doc: Open) => ({ expectedDocument: { key: doc.key, fence: fenceOf(doc) } });

async function fixture(
  sessions = [inventory(first), inventory(second)],
  beforeReply?: () => Promise<void>,
  views?: NativeViews,
) {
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
      if (beforeReply) await beforeReply();
      const identity = callerOf({ kind: "local" }, headers);
      if ("refusal" in identity) throw Error(identity.refusal.detail);
      const { caller } = identity;
      if (path === "/call") return Response.json({ caller });
      if (path.startsWith(`${httpRoutes["capabilities.find"].path}?`))
        return Response.json({ capabilities: [] });
      // The act door crosses to the one Do resolver (capabilities.act); this models the action it admits: the bare
      // operation, its input, and the exact opening (the resolver routes by session, which the action never names).
      const sent = capabilityActRequestSchema.parse(body);
      const key = sent.key.replace(/^op:/, "");
      const input = (sent.input ?? {}) as Record<string, unknown>;
      const target = sent.target ?? { kind: "host" as const };
      if (target.kind === "document" && !views) delete target.session;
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
      if (views && caller.kind === "page" && caller.initiator) {
        expect(pagePressOf(caller)).toMatchObject({
          actionId: sent.id,
          target,
          sourceRevision: "a".repeat(64),
        });
        return Response.json({
          kind: "executed",
          result: {
            kind: "receipt",
            receipt: actionReceiptSchema.parse({
              id: sent.id,
              key: sent.key,
              caller,
              target,
              basis,
              input,
              steps: [],
              recovery: [],
              prepared: { state: "unprepared" },
              startedAt: new Date().toISOString(),
              state: "succeeded",
              result: { status: "Succeeded" },
            }),
          },
        });
      }
      return Response.json({ caller, target, basis, footprint });
    },
  };
  const handle = createPagesHandler(
    join(root, "Pages"),
    undefined,
    live,
    undefined,
    stateFixture(state),
    undefined,
    views,
  );
  const request = (caller: Caller, path: string, body: unknown) =>
    asCaller(
      caller,
      handle,
    )(new Request(`http://host${path}`, { method: "POST", body: JSON.stringify(body) }));
  const send = (verb: "call" | "act", body: unknown, caller: Caller = loadedOn(first)) =>
    request(caller, `/pages/probe/${verb}`, body);
  return { send, request, forwarded, state, handle, root };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

test("a registered pane claims one Page act for the live Pea turn and exact opening", async () => {
  const views = nativeViews();
  const credential = views.register({ session: first.session, surface: "revit-pane" });
  const view = views.read(
    new Request("http://host/pe/native-view", {
      headers: { [nativeViewHeader]: credential },
    }),
  )!;
  const document = actOn(first).expectedDocument;
  const control = {
    id: crypto.randomUUID(),
    key: "script:@witness/src/Witness.cs",
    name: "Write witness",
    document,
    mode: "full" as const,
    input: { input: { witness: "original" } },
    sourceRevision: "a".repeat(64),
  };
  const mount = {
    load: crypto.randomUUID(),
    document: first.key,
    navigation: "1:/page",
    controls: [control],
  };
  const runs = testRegistry();
  const run = { thread: "pane-test", turn: "native-turn" };
  runs.allowBrowserMessage(run.thread, "local", {});
  runs.register(run, [], "local");
  const pea = {
    kind: "pea",
    context: "original-context",
    thread: run.thread,
    run: { ...run, engineCallId: "original-tool-call" },
    root: run,
  } as const;
  const origin = originOf(pea);
  const openTurn = () => !!runs.browserGrant(origin);
  const bind = () => views.bind(first.session, document, async () => openTurn(), openTurn)!;
  views.present(view, mount);
  const old = bind().press(origin, control);
  await Promise.resolve();
  expect(
    views.present(view, { ...mount, load: crypto.randomUUID(), navigation: "2:/page" }),
  ).toBeNull();
  await expect(old).resolves.toMatchObject({ isError: true });
  views.present(view, mount);

  const received = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const f = await fixture(
    [inventory(first)],
    () => {
      received.resolve();
      return gate.promise;
    },
    views,
  );
  const answer = bind().press(origin, control);
  await Promise.resolve();
  const intent = views.present(view, mount)!;
  expect(intent.load).toBe(mount.load);
  const viewer = (load: string): Caller => ({
    ...page,
    load: {
      id: load,
      document: first.key,
      expiresAt: Date.now() + 10000,
      view: { id: view.id, surface: "revit-pane", session: first.session },
    },
  });
  const path = `/pages/probe/act?paneIntent=${intent.id}`;
  const input = {
    key: control.key,
    id: intent.id,
    ...actOn(first),
    mode: control.mode,
    input: control.input,
  };
  expect((await f.request(viewer(crypto.randomUUID()), path, input)).status).toBe(409);
  expect((await f.request(viewer(mount.load), path, { ...input, mode: "safe" })).status).toBe(409);
  expect(
    (await f.request(viewer(mount.load), path, { ...input, input: { script: "inline" } })).status,
  ).toBe(409);
  expect(
    (await f.request(viewer(mount.load), path, { ...input, key: "op:scripting.execute" })).status,
  ).toBe(409);
  const accepted = f.request(viewer(mount.load), path, input);
  const challenge = () => views.present(view, mount)?.confirmation;
  await expect.poll(challenge).toEqual(expect.any(String));
  const confirmation = challenge()!;
  expect(views.present(view, { ...mount, confirmation: crypto.randomUUID() })?.confirmation).toBe(
    confirmation,
  );
  expect(f.forwarded).toEqual([]);
  expect(views.present(view, { ...mount, confirmation })).toBeNull();
  await received.promise;
  expect((await f.request(viewer(mount.load), path, input)).status).toBe(409);
  gate.resolve();
  const response = await accepted;
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(f.forwarded).toHaveLength(1);
  expect(f.forwarded[0]?.body).toMatchObject({
    id: intent.id,
    mode: "full",
    key: control.key,
    input: control.input,
    surface: "revit-pane",
  });
  await expect(answer).resolves.toMatchObject({
    receipt: {
      id: intent.id,
      caller: { ...page, initiator: pea },
      state: "succeeded",
      target: { kind: "document", ...document, session: first.session },
    },
  });
  await expect(answer).resolves.toEqual({ receipt: result.receipt });

  const removed = bind().press(origin, control);
  await Promise.resolve();
  const removedIntent = views.present(view, mount)!;
  const unconfirmed = f.request(
    viewer(mount.load),
    `/pages/probe/act?paneIntent=${removedIntent.id}`,
    {
      ...input,
      id: removedIntent.id,
    },
  );
  await expect.poll(challenge).toEqual(expect.any(String));
  expect(views.present(view, { ...mount, controls: [], confirmation: challenge() })).toBeNull();
  await expect(unconfirmed).resolves.toMatchObject({ status: 409 });
  await expect(removed).resolves.toMatchObject({ isError: true });
  views.present(view, mount);

  vi.useFakeTimers();
  try {
    const expired = bind().press(origin, control);
    await Promise.resolve();
    const lostReply = views.present(view, mount)!;
    const claim = views.claim(
      lostReply.id,
      viewer(mount.load),
      control.key,
      document,
      control.input,
      control.mode,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(challenge()).toEqual(expect.any(String));
    views.present(view, { ...mount, confirmation: challenge() });
    await expect(claim).resolves.toMatchObject({ initiator: pea });
    await vi.advanceTimersByTimeAsync(150_000);
    await expect(expired).resolves.toMatchObject({
      isError: true,
      actionId: lostReply.id,
      text: expect.stringContaining("submitted"),
    });
  } finally {
    vi.useRealTimers();
  }
  views.present(view, mount);
  const stopped = bind().press(origin, control);
  await Promise.resolve();
  const unsettled = views.present(view, mount)!;
  runs.stop(run);
  expect(
    (
      await f.request(viewer(mount.load), `/pages/probe/act?paneIntent=${unsettled.id}`, {
        ...input,
        id: unsettled.id,
      })
    ).status,
  ).toBe(409);
  views.retireSession(first.session);
  await expect(stopped).resolves.toMatchObject({ isError: true });
  expect(f.forwarded).toHaveLength(1);
});

test("a replacement native view invalidates the old registration during claim", async () => {
  const views = nativeViews();
  const registration = { session: first.session, surface: "revit-pane" } as const;
  const access = (credential: string) =>
    new Request("http://host/pe/native-view", { headers: { [nativeViewHeader]: credential } });
  const oldRequest = access(views.register(registration));
  const old = views.read(oldRequest)!;
  const document = actOn(first).expectedDocument;
  const control = {
    id: crypto.randomUUID(),
    key: "script:@witness/src/Witness.cs",
    name: "Witness",
    document,
    input: {},
    sourceRevision: "a".repeat(64),
  };
  const mount = {
    load: crypto.randomUUID(),
    document: document.key,
    navigation: "1:/page",
    controls: [control],
  };
  views.present(old, mount);
  const check = Promise.withResolvers<boolean>();
  const checking = Promise.withResolvers<void>();
  let checks = 0;
  const bound = views.bind(
    first.session,
    document,
    async () => {
      if (++checks === 1) return true;
      checking.resolve();
      return check.promise;
    },
    () => true,
  )!;
  const initiating = originOf({ kind: "pea", context: "original", thread: "pane" });
  const settled = bound.press(initiating, control);
  await Promise.resolve();
  const intent = views.present(old, mount)!;
  const claim = views.claim(
    intent.id,
    {
      ...page,
      load: {
        id: mount.load,
        document: document.key,
        expiresAt: Date.now() + 10_000,
        view: { id: old.id, surface: "revit-pane", session: first.session },
      },
    },
    control.key,
    document,
    control.input,
    undefined,
  );
  await checking.promise;
  const replacementRequest = access(views.register(registration));
  const replacement = views.read(replacementRequest)!;
  expect(replacement.id).not.toBe(old.id);
  expect(views.read(oldRequest)).toBeUndefined();
  expect(views.retire(oldRequest)).toBe(false);
  expect(views.read(replacementRequest)).toBe(replacement);
  check.resolve(true);
  await expect(claim).resolves.toBeNull();
  await expect(settled).resolves.toMatchObject({ isError: true });
});

test("one Page writes two documents, one per load, with no grant, pin, acquisition or binding file", async () => {
  const f = await fixture();
  for (const doc of [first, second]) {
    const response = await f.send(
      "act",
      { key: "revit.context.lens", ...actOn(doc) },
      loadedOn(doc),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      caller: page,
      target: { kind: "document", key: doc.key, fence: fenceOf(doc) },
      basis: null,
    });
  }
  // One act resolver: a Page act crosses to capabilities.act.
  const act = httpRoutes["capabilities.act"].path;
  expect(f.forwarded.map(({ path }) => path)).toEqual([act, act]);
  expect(existsSync(join(f.state, "probe", "binding.json"))).toBe(false);
});

test("a document act that names no opening it read is refused stale, and nothing crosses", async () => {
  const f = await fixture();
  const response = await f.send("act", { key: "revit.context.lens" });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ refusal: { code: "stale-fence" } });
  const reopened = await f.send("act", {
    key: "revit.context.lens",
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

test("a Page opened on no document forwards no document header and uses a host action target", async () => {
  const f = await fixture();
  const call = await f.send("call", { key: "bridge.sessions.list" }, loadedOn(null));
  expect(await call.json()).toEqual({ caller: page });
  expect(f.forwarded[0]).toMatchObject({ path: "/call", body: { key: "bridge.sessions.list" } });
  expect(f.forwarded[0]!.headers[HOST_RPC_DOCUMENT_KEY_HEADER]).toBeUndefined();
  const act = await f.send("act", { key: "test.host" }, loadedOn(null));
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
    retireContextFromHeader(token);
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
  const device: Caller = { kind: "external-mcp", context: "c", label: "Laptop", device: "d" };
  const named = (target: string) =>
    f.request(device, `/pages/probe/call?target=${encodeURIComponent(target)}`, {
      key: "revit.context.summary",
    });
  expect((await named("")).status).toBe(400);
  const call = (target: DocumentKey) =>
    f.send("call", { key: "revit.context.summary" }, loadedOn({ key: target }));
  const closed = await call(fixtureDocumentKey("c/closed"));
  expect(closed.status).toBe(409);
  expect(await closed.json()).toMatchObject({ resolution: { reason: "document-closed" } });
  const ambiguous = await call(first.key);
  expect(ambiguous.status).toBe(409);
  expect(await ambiguous.json()).toMatchObject({ resolution: { reason: "ambiguous" } });
  expect(f.forwarded).toEqual([]);
});

test("two Places of one Page share one log, each row stamped with its load's document", async () => {
  const f = await fixture();
  const append = (doc: Open | null, event: object) =>
    f.request(loadedOn(doc), "/pages/probe/events", event);
  expect(await (await append(first, { type: "note", n: 1 })).json()).toMatchObject({
    seq: 1,
    document: first.key,
  });
  expect(await (await append(second, { type: "note", n: 2 })).json()).toMatchObject({
    seq: 2,
    document: second.key,
  });
  expect(await (await append(null, { type: "note", n: 3 })).json()).toMatchObject({
    seq: 3,
    document: null,
  });
});

test("a Page loaded on one document is refused at another, by query, opening or stamp", async () => {
  const f = await fixture();
  const onFirst = loadedOn(first);
  const asks = [
    f.request(onFirst, `/pages/probe/call?target=${encodeURIComponent(second.key)}`, {
      key: "revit.context.summary",
    }),
    f.send("act", { key: "revit.context.lens", ...actOn(second) }, onFirst),
    f.request(onFirst, `/pages/probe/events?target=${encodeURIComponent(second.key)}`, {
      type: "note",
    }),
  ];
  for (const response of await Promise.all(asks)) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ refusal: { code: "page.other-document" } });
  }
  // A Page with no load (only a forwarded crossing has one) never reaches its own doors.
  const bare = await f.send("act", { key: "revit.context.lens", ...actOn(first) }, page);
  expect(await bare.json()).toMatchObject({ refusal: { code: "grant.context-cannot-hold" } });
  expect(f.forwarded).toEqual([]);
});

// ADR 0062 rule 5 at the host's opener: a plain navigation to a Page lands on its Place, which
// records the sole open document only for a Page that needs one. Mutant, run red once
// (2026-11-30): the redirect filled the sole document for a Page that needs none.
test.each([
  ["none", 0, undefined],
  ["none", 1, undefined],
  ["none", 2, undefined],
  ["document", 0, undefined],
  ["document", 1, "first"],
  ["document", 2, undefined],
] as const)(
  "a raw navigation to a Page needing %s with %i open lands on %s",
  async (needs, count, expected) => {
    const f = await fixture([inventory(first), inventory(second)].slice(0, count));
    const head = needs === "none" ? "" : `<meta name="pe-needs" content="${needs}">`;
    await writeFile(join(f.root, "Pages", "probe", "index.html"), `${head}<title>Probe</title>`);
    const response = await asCaller(
      human,
      f.handle,
    )(new Request("http://host/pages/probe/", { headers: { "sec-fetch-dest": "document" } }));
    expect(response.status).toBe(302);
    const landed = new URL(response.headers.get("location")!, "http://host");
    expect(landed.pathname).toBe("/page");
    expect(landed.searchParams.get("target") ?? undefined).toBe(
      expected === undefined ? undefined : first.key,
    );
  },
);

test("a Page's event stream closes when its load expires", async () => {
  const f = await fixture();
  const handle = asCaller(loadedOn(first, Date.now() + 300), f.handle);
  const stream = await handle(new Request("http://host/pages/probe/events"));
  expect(stream.headers.get("content-type")).toBe("text/event-stream");
  const reader = stream.body!.getReader();
  const ended = (async () => {
    while (!(await reader.read()).done);
    return "closed";
  })();
  const late = new Promise((resolve) => setTimeout(() => resolve("still open"), 3_000));
  expect(await Promise.race([ended, late])).toBe("closed");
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

test("aborting a Page request releases its credential before its forward settles", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture(undefined, () => {
    entered.resolve();
    return release.promise;
  });
  const abort = new AbortController();
  const before = currentDiagnosticSecrets().size;
  const pending = asCaller(
    loadedOn(first),
    f.handle,
  )(
    new Request("http://host/pages/probe/call", {
      method: "POST",
      body: JSON.stringify({ key: "revit.context.lens" }),
      signal: abort.signal,
    }),
  );
  try {
    await entered.promise;
    expect(currentDiagnosticSecrets().size).toBe(before + 1);
    abort.abort();
    expect(currentDiagnosticSecrets().size).toBe(before);
  } finally {
    release.resolve();
    await pending.catch(() => undefined);
  }
});

test("a Page's catalogue answer names the exact opening it was read for, from the host's inventory", async () => {
  const f = await fixture();
  const find = (doc: Open | null) =>
    asCaller(loadedOn(doc), f.handle)(new Request("http://host/pages/probe/find?key=x"));
  const answer = await find(first);
  expect(answer.status, await answer.clone().text()).toBe(200);
  expect(decodeURIComponent(answer.headers.get("x-pe-resolved-document-key")!)).toBe(first.key);
  expect(JSON.parse(decodeURIComponent(answer.headers.get("x-pe-resolved-fence")!))).toEqual(
    fenceOf(first),
  );
  expect(await answer.json()).toEqual({ capabilities: [] });
  // On no document there is no opening to name.
  expect((await find(null)).headers.get("x-pe-resolved-fence")).toBeNull();
});

// Review 65b5d841 #4: the answer names an opening only in the session its catalog was searched in.
test("a strip Page's catalogue answer names no opening from another Revit session", async () => {
  const f = await fixture();
  const find = (session: string) =>
    asCaller(
      {
        ...page,
        load: {
          document: first.key,
          expiresAt: Date.now() + 60_000,
          view: { id: "v", surface: "revit-strip", session },
        },
      } satisfies Caller,
      f.handle,
    )(new Request("http://host/pages/probe/find?key=x"));
  expect((await find("a")).headers.get("x-pe-resolved-fence")).not.toBeNull();
  expect((await find("b")).headers.get("x-pe-resolved-fence")).toBeNull();
});
