import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Effect } from "effect";
import { z } from "zod";
import {
  documentRows,
  readingRequestSchema,
  recentRows,
  type Machine,
} from "@pe/host-contracts/agent";
import type { ResourceObserver } from "../src/resource-adapters.ts";
import { machineFixture } from "../../../packages/host-contracts/tests/agent/machine-fixture.ts";
import {
  buildCapabilities,
  createCapabilityCatalogSource,
} from "../../../packages/mcps/src/pea/capabilities.ts";
import { fixture } from "./host-read-graph.test-support.ts";
import { sessionView } from "./effect-test.ts";
import { replay } from "./sdk-replay.ts";
import { read } from "@pe/host-internal/reads/evaluator";
import { registeredReads } from "../src/reads/routes.ts";
import { resources } from "@pe/host-internal/builtin-read-handles";
import { hostResourceObserver } from "../src/resource-adapters.ts";
import { machineClock, type MachineListener } from "../src/machine.ts";
import { listBridgeSessions } from "../src/local-ops.ts";
import type { HostSessionInventory } from "../src/session-inventory.ts";

const sdk = vi.hoisted(() => ({
  answer: (_args: readonly string[]): string => {
    throw Error("Unexpected SDK launch");
  },
}));
vi.mock("../src/host-ownership.ts", async (original) => ({
  ...(await original<typeof import("../src/host-ownership.ts")>()),
  hostRevitState: { kind: "machine" },
}));
// Only process I/O is recorded. SDK argv, envelope validation and reading owner stay real.
vi.mock("@pe/host-internal/host-child", async (original) => {
  const real = await original<typeof import("@pe/host-internal/host-child")>();
  const { Effect } = await import("effect");
  return {
    ...real,
    runHostChild: (_command: string, args: readonly string[]) =>
      Effect.sync(() => ({ stdout: sdk.answer(args), stderr: "", output: "" })),
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const instant = (n: number) => new Date(Date.UTC(2026, 10, 8, 0, n)).toISOString();
const seed = machineFixture([{ session: "running", documents: [] }]);
const machineAt = (n: number): Machine => ({ ...seed, observedAtUtc: instant(n) });

async function surface(observer: ResourceObserver, list?: HostSessionInventory["Service"]["list"]) {
  const definition = read("test.resource-content", {
    input: readingRequestSchema,
    output: z.unknown(),
    run: (ctx, args) =>
      ctx.read(
        args.kind === "machine"
          ? resources.machine
          : args.kind === "capabilities"
            ? resources.capabilities
            : args.kind === "inventory"
              ? resources.inventory
              : resources.recents,
        args,
      ),
  });
  const unregister = registeredReads.register({ probe: definition });
  const host = await fixture(false, { resourceObserver: observer, list });
  return {
    async post(args: z.infer<typeof readingRequestSchema>) {
      const response = await host.probe({ read: definition.name, args });
      const body = await response.json();
      // A raced read refuses at the door (409 `read.refresh-needed`) with the reason in words.
      return response.ok
        ? { refused: null, value: body.value, reason: undefined }
        : { refused: body.problem, value: null, reason: body.message };
    },
    async close() {
      unregister();
      await host.close();
    },
  };
}

// The live wound (drive gate-c80e644a): 32 of 117 consecutive machine frames differed only in the
// SDK queue's running request, which is whichever read the census poll caught in flight.
test("machine HTTP version ignores the SDK queue's running request; the host settles a race itself, and a lasting one refuses in plain words", async () => {
  let samples = 0,
    change: "queue" | "once" | "lasting" = "queue";
  const session = seed.revit.sessions![0]!,
    row = session.row;
  if (row.case !== "controlled-active") throw Error("Fixture needs a controlled session");
  const bridge = row.bridge;
  if (bridge.bridge !== "ready") throw Error("Fixture needs a ready bridge");
  const stamp = machineClock();
  const owner = {
    current: () => seed,
    refresh: async () => seed,
    fresh: async () => seed,
    acquisitions: () => [],
    observe(accept: MachineListener) {
      const n = ++samples,
        caught = n % 2 === 0;
      const gone = change === "once" ? n === 2 : change === "lasting" && caught;
      const value: Machine = {
        ...machineAt(n),
        revit: {
          ...seed.revit,
          sessions: gone
            ? []
            : [
                {
                  ...session,
                  row: {
                    ...row,
                    bridge: {
                      ...bridge,
                      queue: {
                        depth: 0,
                        health: "responsive",
                        lastTickUtc: instant(n),
                        runningKey: caught ? "doc.list" : null,
                        runningRequestId: caught ? `doc-list-${n}` : null,
                        runningStartedUtc: caught ? instant(n) : null,
                      },
                    },
                  },
                },
              ],
        },
      };
      accept(value, stamp(value));
      return () => {};
    },
  };
  const http = await surface(
    hostResourceObserver(undefined, undefined, undefined, undefined, undefined, owner),
  );
  try {
    const packet = await http.post({ kind: "machine" });
    expect(packet, JSON.stringify(packet).slice(0, 400)).toMatchObject({ refused: null });
    expect(samples, "one read and its final validation").toBe(2);
    change = "once";
    samples = 0;
    expect(
      await http.post({ kind: "machine" }),
      "a raced first read is re-evaluated on the host",
    ).toMatchObject({ refused: null });
    expect(samples).toBe(4);
    change = "lasting";
    samples = 0;
    const refused = await http.post({ kind: "machine" });
    expect(refused).toMatchObject({
      refused: "read.refresh-needed",
      value: null,
      reason: "The machine input changed while this was being read.",
    });
    expect(samples, "three evaluations, then the refusal").toBe(6);
  } finally {
    await http.close();
  }
}, 60_000);

/** A publicly discoverable native operation: unavailable until a bridge catalog names it. */
const nativeRow = () => {
  const native = buildCapabilities({
    ops: [],
    availabilityKnown: true,
    routes: [],
    packages: [],
    skills: [],
  }).find((row) => row.kind === "op" && row.availability?.state === "unavailable");
  if (!native) throw Error("Fixture needs one publicly discoverable native operation");
  return native;
};
const stubOps = (operations: () => { key: string }[]) =>
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/ops")) return Response.json({ operations: operations() });
    if (url.includes("/instances/readings?read=recents"))
      return Response.json({ result: { recents: [] } });
    throw Error(`Unexpected catalogue transport ${url}`);
  });
const availabilityOf = (catalog: unknown, key: string) =>
  (
    catalog as { capabilities: { key: string; availability?: { state: string } }[] }
  ).capabilities.find((row) => row.key === key)?.availability?.state;

// The catalog serves its last list and refreshes behind it (stale-while-revalidate). The fence is
// the reading's: a refresh that lands between a read and its validation read and changes the
// list must refuse, never publish two generations as current; one that changes only the clock
// or the embedded machine sample publishes.
test("capabilities HTTP version ignores refreshes and embedded-machine samples, but fences a refresh that changes capabilities mid-read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  let samples = 0,
    live = false,
    mode: "catalog" | "machine" | "content" = "catalog";
  const native = nativeRow();
  const scope = { bridgeSessionId: "fixture", documentKey: fixtureDocumentKey("catalog") };
  stubOps(() => (live ? [{ key: native.key.slice(3) }] : []));
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://recorded",
    registrations: [],
    machine: () => machineAt(mode === "machine" ? samples : 0),
    content: async () => ({ packages: [], skills: [], diagnostics: [] }),
  });
  const observed: unknown[] = [];
  const observer = hostResourceObserver(
    undefined,
    undefined,
    undefined,
    "http://host",
    async () => {
      const n = ++samples;
      vi.setSystemTime(instant(mode === "machine" ? 0 : n));
      const value = await catalog.read(scope);
      observed.push(value);
      // After each odd read, a change signal's refresh lands before the validation read.
      if (n % 2 === 1 && mode !== "machine") {
        vi.setSystemTime(new Date(Date.parse(instant(n)) + 30_000));
        if (mode === "content") live = !live;
        await catalog.changed({ kind: "documents", sessionId: scope.bridgeSessionId });
      }
      return Response.json(value);
    },
  );
  const http = await surface(observer);
  try {
    for (const drift of ["catalog", "machine"] as const) {
      mode = drift;
      samples = 0;
      observed.length = 0;
      await catalog.changed({ kind: "documents", sessionId: scope.bridgeSessionId });
      const packet = await http.post({ kind: "capabilities" });
      expect.soft(packet, `${drift}: ${JSON.stringify(packet)}`).toMatchObject({ refused: null });
      expect(observed).toHaveLength(2);
      // SDK extensions can be stripped by contract decoding; sampling evidence must stay exact.
      const original = observed[0] as { at: string; machine: { observedAtUtc: string } };
      expect.soft(packet.value, "sampling evidence still reaches the HTTP consumer").toMatchObject({
        at: original.at,
        machine: { observedAtUtc: original.machine.observedAtUtc },
      });
      expect(observed[0]).not.toEqual(observed[1]);
    }
    mode = "content";
    samples = 0;
    observed.length = 0;
    expect(await http.post({ kind: "capabilities" })).toMatchObject({
      refused: "read.refresh-needed",
      value: null,
      reason: "The capabilities input changed while this was being read.",
    });
    expect(availabilityOf(observed[0], native.key)).toBe("unavailable");
    expect(availabilityOf(observed[1], native.key)).toBe("available");
  } finally {
    await http.close();
  }
}, 60_000);

test("a held capabilities Reading republishes after each settled catalog refresh", async () => {
  let live = false,
    reads = 0;
  const native = nativeRow();
  const scope = { bridgeSessionId: "fixture", documentKey: fixtureDocumentKey("catalog") };
  let landed = Promise.withResolvers<void>();
  let started = Promise.withResolvers<void>();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/ops")) return Response.json({ result: { recents: [] } });
    if (live) {
      started.resolve();
      await landed.promise;
    }
    return Response.json({ operations: live ? [{ key: native.key.slice(3) }] : [] });
  });
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://recorded",
    registrations: [],
    machine: () => machineAt(0),
    content: async () => ({ packages: [], skills: [], diagnostics: [] }),
  });
  const published: { kind: string; value?: unknown }[] = [];
  const stop = hostResourceObserver(
    undefined,
    undefined,
    undefined,
    "http://host",
    async () => {
      reads++;
      return Response.json(await catalog.read(scope));
    },
    undefined,
    undefined,
    catalog.observe,
  )(
    readingRequestSchema.parse({
      kind: "capabilities",
      doc: scope.documentKey,
      session: scope.bridgeSessionId,
    }),
    (frame) => published.push(frame),
  );
  try {
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(availabilityOf(published[0]!.value, native.key)).toBe("unavailable");
    for (let i = 0; i < 10; i++) await catalog.read({ ...scope, bridgeSessionId: `idle-${i}` });
    live = true;
    const refresh = catalog.changed({ kind: "documents", sessionId: scope.bridgeSessionId });
    await started.promise;
    let served: string | undefined;
    void catalog.read(scope).then((value) => {
      served = availabilityOf(value, native.key);
    });
    await vi.waitFor(() => expect(served).toBe("unknown"));
    await vi.waitFor(() => expect(published).toHaveLength(2));
    expect(availabilityOf(published[1]!.value, native.key)).toBe("unknown");
    landed.resolve();
    await refresh;
    await vi.waitFor(() => expect(published).toHaveLength(3));
    expect(published[2]).toMatchObject({ kind: "snapshot" });
    expect(availabilityOf(published[2]!.value, native.key)).toBe("available");

    landed = Promise.withResolvers<void>();
    started = Promise.withResolvers<void>();
    const readsBeforeRepeat = reads;
    const repeated = catalog.changed({ kind: "documents", sessionId: scope.bridgeSessionId });
    await started.promise;
    await vi.waitFor(() => expect(published).toHaveLength(4));
    landed.resolve();
    await repeated;
    await vi.waitFor(() => expect(published).toHaveLength(5));
    expect(reads).toBe(readsBeforeRepeat + 2);
    expect(availabilityOf(published[4]!.value, native.key)).toBe("available");
  } finally {
    landed.resolve();
    stop();
  }
});

test("an evicted cold scope rejoins its original flight and disconnect clears availability before refresh", async () => {
  const key = nativeRow().key;
  const first = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<void>();
  const replacementStarted = Promise.withResolvers<void>();
  let reads = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/ops")) return Response.json({ result: { recents: [] } });
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    const session = headers.get("x-pe-bridge-session-id");
    if (session !== "held") return Response.json({ operations: [] });
    if (++reads === 1) await first.promise;
    else {
      replacementStarted.resolve();
      await replacement.promise;
      return Response.json({ bridgeCatalogError: "No session matched" });
    }
    return Response.json({ operations: [{ key: key.slice(3) }], bridgeSessionId: session });
  });
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://recorded",
    registrations: [],
    machine: () => machineAt(0),
  });
  const scope = { bridgeSessionId: "held", documentKey: fixtureDocumentKey("catalog") };
  const cold = catalog.read(scope);
  try {
    for (let i = 0; i < 9; i++) await catalog.read({ ...scope, bridgeSessionId: `idle-${i}` });
    const joined = catalog.read(scope);
    await Promise.resolve();
    expect(reads).toBe(1);
    first.resolve();
    expect(availabilityOf(await cold, key)).toBe("available");
    expect(availabilityOf(await joined, key)).toBe("available");

    const invalidating = catalog.changed({ kind: "disconnected", sessionId: "held" });
    await replacementStarted.promise;
    const before = await catalog.read(scope);
    expect(availabilityOf(before, key)).toBe("unknown");
    expect(before.sources.catalog).toMatchObject({
      state: "unknown",
      reason: expect.stringContaining("disconnected"),
    });
    replacement.resolve();
    await invalidating;
  } finally {
    first.resolve();
    replacement.resolve();
  }
});

// Host startup: the background Pod import, the recents read (slower than its 2 s budget when cold)
// and the machine's sessions each land on their own clock, and the catalog carries all three. Each
// landed inside a different evaluation, so the three evaluations of a first publication all raced.
test("a catalog read during startup settles current: other owners' content is not the catalog's version", async () => {
  let samples = 0;
  const recents = Promise.withResolvers<Response>();
  const recent = {
    title: "Model",
    path: "C:/Models/Model.rvt",
    isCloud: false,
    region: null,
    projectGuid: null,
    modelGuid: null,
    year: 2025,
    savedYear: 2025,
    rank: 1,
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/ops")) return Response.json({ operations: [] });
    if (url.includes("/instances/readings?read=recents")) return (await recents.promise).clone();
    throw Error(`Unexpected catalogue transport ${url}`);
  });
  const page = {
    key: "page:@pages/shipped",
    kind: "page" as const,
    icon: { glyph: "PanelTop" },
    title: "Shipped",
    description: "Page shared state.",
    needs: "nothing" as const,
    effect: "query" as const,
    mutates: false,
    principal: ["human" as const],
    input: {},
    source: "pages",
    rank: 1,
    package: { id: "pages", path: "shipped/index.html", sha256: "0".repeat(64) },
    projection: { pane: "page" },
  };
  let imported = false;
  const catalog = createCapabilityCatalogSource({
    hostBaseUrl: "http://recorded",
    registrations: [],
    machine: () => (samples >= 6 ? seed : machineFixture([])),
    content: async () => ({
      packages: [],
      skills: [],
      pages: imported ? [page] : [],
      diagnostics: [],
    }),
  });
  const observed: {
    sources: Record<string, { state: string; reason?: string }>;
    capabilities: { kind: string }[];
  }[] = [];
  const http = await surface(
    hostResourceObserver(undefined, undefined, undefined, "http://host", async () => {
      const n = ++samples;
      // The import's `changed` invalidates the catalog (pe-routes.ts, createContributionContent).
      if (n === 2) {
        imported = true;
        await catalog.changed({ kind: "content" });
      }
      if (n === 4) recents.resolve(Response.json({ result: { recents: [recent] } }));
      const value = await catalog.read();
      // The route's own projection (pe-routes.ts, capabilities.find): documents and recents are rows too.
      const served = {
        ...value,
        capabilities: [...value.capabilities, ...documentRows(value), ...recentRows(value)],
      };
      observed.push(served);
      return Response.json(served);
    }),
  );
  try {
    const packet = await http.post({ kind: "capabilities" });
    expect(packet, JSON.stringify(packet).slice(0, 400)).toMatchObject({ refused: null });
    expect(packet.reason).toBeUndefined();
    expect(samples, "the import's rows raced one evaluation; the next one settled").toBe(4);
    expect(observed[2]!.sources.recents).toMatchObject({
      state: "unknown",
      reason: expect.stringMatching(/^still reading/),
    });
    expect(observed[3]!.sources.recents).toEqual({ state: "ready" });
    expect(observed[3]!.capabilities.some((row) => row.kind === "recent")).toBe(true);
    expect(packet.value.capabilities, "the published Value is the read's own sample").toEqual(
      observed[2]!.capabilities,
    );
  } finally {
    await http.close();
  }
}, 60_000);

test("SDK HTTP versions ignore session/document/holdings sampling and request ids; doctor polls preserve genuine diagnoses", async () => {
  let samples = 0,
    changed = false,
    variant = "sessions-observation";
  const bodies: unknown[] = [];
  sdk.answer = (args) => {
    const n = ++samples;
    const verb = variant.startsWith("sessions")
      ? "session-list"
      : variant === "documents"
        ? "doc-list"
        : "doctor";
    expect(args).toContain("--json");
    const envelope = JSON.parse(replay(verb, {}, verb === "doctor" ? "none" : "ok"));
    if (variant === "sessions-observation") envelope.result.sessions[0].observedAtUtc = instant(n);
    if (variant === "sessions-request") envelope.result.requestId = `poll-${n}`;
    if (variant === "documents") envelope.resolved.observedAtUtc = instant(n);
    if (changed && n % 2 === 0) {
      if (verb === "session-list") envelope.result.sessions = [];
      else if (verb === "doc-list") envelope.result.documents = [];
      else envelope.result.checks[0].ok = !envelope.result.checks[0].ok;
    }
    bodies.push(envelope);
    return JSON.stringify(envelope);
  };
  const owner = {
    current: () => {
      const n = ++samples;
      const row = seed.revit.sessions![0]!;
      return {
        ...machineAt(n),
        revit: {
          ...seed.revit,
          sessions: [
            {
              ...row,
              documents: [
                {
                  sessionId: "sdk-0",
                  openId: "doc",
                  title: "Model",
                  path: null,
                  stamp: { saves: 0, isModified: false },
                  source: null,
                  hosts: null,
                  isActive: true,
                  key: fixtureDocumentKey("model"),
                  fence: fixtureFence({ openId: "doc" }),
                  kind: null,
                  changeRevision: null,
                  isFamily: false,
                  window: null,
                  isWorkshared: null,
                  isDetached: null,
                  isCloud: null,
                  centralPath: null,
                  region: null,
                  projectGuid: null,
                  modelGuid: null,
                  persistence: null,
                },
              ],
              holdingsLeg: { observedAtUtc: instant(n), attemptedAtUtc: instant(n), error: null },
              holdings: [
                {
                  openId: "doc",
                  title: "Model",
                  holdings: {
                    empty: true,
                    unsaved: false,
                    workshared: true,
                    savedNotSynced: null,
                    elements: [],
                    worksets: changed && n % 2 === 0 ? ["HVAC"] : [],
                  },
                },
              ],
            },
          ],
        },
      };
    },
    refresh: async () => seed,
    fresh: async () => seed,
    acquisitions: () => [],
    observe: () => () => {},
  };
  const http = await surface(
    hostResourceObserver(undefined, undefined, undefined, undefined, undefined, owner),
  );
  try {
    expect(
      readingRequestSchema.safeParse({ kind: "sdk", read: "documents" }).success,
      "the reading boundary refuses a per-session reading without a session",
    ).toBe(false);
    for (const name of [
      "sessions-observation",
      "sessions-request",
      "documents",
      "doctor",
      "holdings",
    ]) {
      variant = name;
      samples = 0;
      changed = false;
      bodies.length = 0;
      const request =
        name === "holdings"
          ? {
              kind: "sdk" as const,
              read: "holdings" as const,
              section: "worksets" as const,
              key: fixtureDocumentKey("model"),
              limit: 50,
            }
          : name === "documents"
            ? // A per-session reading names its session; the SDK ladder never picks one.
              { kind: "sdk" as const, read: "documents" as const, session: { id: "sdk-session" } }
            : {
                kind: "sdk" as const,
                read: name.startsWith("sessions") ? ("sessions" as const) : ("doctor" as const),
              };
      const packet = await http.post(request);
      expect(samples, "the actual SDK reading owner reacquired at final validation").toBe(2);
      expect.soft(packet, `${name}: ${JSON.stringify(packet)}`).toMatchObject({ refused: null });
      if (name === "holdings")
        expect.soft(packet.value).toMatchObject({
          observedAtUtc: instant(1),
          leg: { observedAtUtc: instant(1), attemptedAtUtc: instant(1) },
        });
      if (name !== "holdings") {
        expect.soft(packet.value).toEqual(bodies[0]);
        if (name === "doctor")
          expect(bodies[0], "doctor's named contract has no sampling clock/request field").toEqual(
            bodies[1],
          );
        else expect(bodies[0]).not.toEqual(bodies[1]);
      }
      samples = 0;
      changed = true;
      expect(await http.post(request), name).toMatchObject({
        refused: "read.refresh-needed",
        value: null,
        reason: "The sdk input changed while this was being read.",
      });
    }
  } finally {
    await http.close();
  }
}, 60_000);

test("inventory HTTP version ignores a new equal bridge observation, but fences document and incarnation changes", async () => {
  let samples = 0,
    change: "none" | "document" | "incarnation" = "none";
  const bodies: unknown[] = [];
  // The inventory's owner is HostSessionInventory (a138a6e1), for a graph read as for the stream: the
  // resource adapter refuses it ("Host does not own 'inventory'"), so it is never asked.
  const http = await surface(hostResourceObserver(), () => {
    const n = ++samples;
    const view = sessionView({
      connected: true,
      sessionId: "running",
      processId: 42,
      processStartUtcUnixMs: change === "incarnation" && n % 2 === 0 ? 2000 : 1000,
      state: {
        activeDocumentTitle: change === "document" && n % 2 === 0 ? "Other" : "Model",
        activeDocumentObservedAtUnixMs: n * 1000,
        openDocuments: [{ openId: "doc", key: fixtureDocumentKey("model"), title: "Model" }],
      },
    });
    return Effect.map(listBridgeSessions(Effect.succeed([view])), (value) => {
      bodies.push(value);
      return value;
    });
  });
  try {
    const packet = await http.post({ kind: "inventory" });
    expect(samples).toBe(2);
    expect(bodies[0]).not.toEqual(bodies[1]);
    expect.soft(packet, JSON.stringify(packet)).toMatchObject({ refused: null });
    expect.soft(packet.value).toEqual(bodies[0]);
    for (const content of ["document", "incarnation"] as const) {
      change = content;
      samples = 0;
      expect(await http.post({ kind: "inventory" }), content).toMatchObject({
        refused: "read.refresh-needed",
        value: null,
        reason: "The inventory input changed while this was being read.",
      });
    }
  } finally {
    await http.close();
  }
}, 60_000);

test("host-status publishes slow polls in order until the last release", async () => {
  vi.useFakeTimers();
  let samples = 0;
  let signal: AbortSignal | null | undefined;
  const read = async (_url: URL, init?: RequestInit) => {
    signal = init?.signal;
    const generation = ++samples;
    await new Promise<void>((resolve) => setTimeout(resolve, 8_000));
    return Response.json({ generation });
  };
  const published: unknown[] = [];
  const stop = hostResourceObserver(
    undefined,
    undefined,
    undefined,
    "http://host",
    read,
  )(readingRequestSchema.parse({ kind: "host-status" }), (frame) => published.push(frame));
  try {
    await vi.advanceTimersByTimeAsync(21_000);
    expect.soft(samples).toBe(2);
    expect.soft(published).toMatchObject([
      { kind: "snapshot", value: { generation: 1 } },
      { kind: "snapshot", value: { generation: 2 } },
    ]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(samples).toBe(3);
    stop();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(samples).toBe(3);
    expect(published).toHaveLength(2);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
