import { memoryLanding } from "../src/route-workspace.ts";
import { bindWork, workWriteAckSchema } from "@pe/agent-contracts";
import { fixtureDocumentKey } from "../../agent-contracts/tests/document-fixture.ts";
import {
  observeResources,
  resourceResponse,
  updateResourceSubscriptions,
} from "../src/resource-stream.ts";
import { expect, test, vi } from "vite-plus/test";
import { isDeepStrictEqual } from "node:util";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { z } from "zod";
import {
  address,
  draftCellSchema,
  routeBindingsSchema,
  workKey,
  resolveValue,
} from "@pe/agent-contracts";
import type { WorkAuthor, RouteStatePatch, RouteStateSpec, WorkKey } from "@pe/agent-contracts";
import { RouteWorkspace } from "../src/route-workspace.ts";
import type {
  RouteDocumentStore,
  RouteWorkspaceEvent,
  RouteWorkspaceRegistration,
} from "../src/route-workspace.ts";

const documentSchema = z
  .object({
    bindings: routeBindingsSchema,
    values: z.record(z.string(), z.string()).default({}),
    count: z.number().int().default(0),
  })
  .prefault({});
type TestDocument = z.infer<typeof documentSchema>;

function registration(): RouteWorkspaceRegistration {
  const spec = {
    route: "test-route",
    title: "Test Route",
    description: "A test collaborative route.",
    schema: documentSchema,
  } satisfies RouteStateSpec<typeof documentSchema>;
  return { spec };
}

function memoryStore() {
  const state = new Map<string, unknown>();
  const key = (targetKey: string, route: string) => `${targetKey}\0${route}`;
  const landing = memoryLanding();
  const store: RouteDocumentStore = {
    getState: async ({ targetKey, route }) => structuredClone(state.get(key(targetKey, route))),
    ...landing,
    moveState: async ({ lineages, moves }) => {
      const pairs = moves.map((move) => ({
        ...move,
        from: key(move.fromTargetKey, move.route),
        to: key(move.toTargetKey, move.route),
      }));
      if (
        pairs.some(
          ({ from, to, expectedSource }) =>
            state.get(to) != null || !isDeepStrictEqual(state.get(from), expectedSource),
        )
      )
        return false;
      for (const { from, to } of pairs) {
        state.set(to, state.get(from));
        state.delete(from);
      }
      landing.land(lineages);
      return true;
    },
    setState: async ({ targetKey, route, value }) => {
      state.set(key(targetKey, route), structuredClone(value));
    },
  };
  return { store, state };
}

function workspace(
  store: RouteDocumentStore,
  options: {
    registration?: RouteWorkspaceRegistration;
  } = {},
) {
  return new RouteWorkspace({
    registrations: [options.registration ?? registration()],
    store,
  });
}

const documentA: WorkKey = {
  binding: "document" as const,
  route: "test-route",
  target: fixtureDocumentKey(address("C:\\Models\\A.rvt")),
};

test("trusted publish requires a resolvable caller and stamps the resolved author", async () => {
  const options = { registrations: [{ spec: cellSpec }], store: memoryStore().store };
  expect(() => new RouteWorkspace(options).publish(documentA, "test-route", [], 0)).toThrow(
    "admitted caller",
  );
  const routes = new RouteWorkspace({
    ...options,
    publicationActor: () => ({ kind: "pea", thread: "test-thread" }),
  });
  expect(
    await routes.publish(
      documentA,
      "test-route",
      [{ path: ["esp", "a"], value: { edit: { value: { inWg: 1 } } } }],
      0,
    ),
  ).toMatchObject({ ok: true, doc: { esp: { a: { edit: { by: "pea" } } } } });
});
const documentB: WorkKey = {
  binding: "document" as const,
  route: "test-route",
  target: fixtureDocumentKey(address("C:\\Models\\B.rvt")),
};

test("throwing accepted and publish listeners cannot fail a committed write or skip peers", async () => {
  const memory = memoryStore();
  const module = workspace(memory.store);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const accepted = vi.fn();
  const published = vi.fn();
  const stops = [
    module.observeAccepted(
      documentA,
      () => {
        throw Error("accepted listener failed");
      },
      undefined,
      false,
    ),
    module.observeAccepted(documentA, accepted, undefined, false),
    module.subscribeUncaptured(() => {
      throw Error("publish listener failed");
    }),
    module.subscribeUncaptured(published),
  ];
  try {
    const result = await bind(module).apply("human", [{ path: ["count"], value: 1 }], 0);
    expect(result).toMatchObject({ ok: true, revision: 1 });
    expect(await bind(workspace(memory.store)).read()).toMatchObject({
      revision: 1,
      doc: { count: 1 },
    });
    expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: 1 }));
    expect(published).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ok: true, revision: 1 }),
    );
    expect(logged.mock.calls.map(([message]) => message)).toEqual([
      "Work accepted listener failed",
      "Work publication listener failed",
    ]);
  } finally {
    stops.forEach((stop) => stop());
    logged.mockRestore();
  }
});

function bind(module: RouteWorkspace, scope: WorkKey = documentA) {
  return {
    read: () => module.read(scope, "test-route"),
    apply: (actor: WorkAuthor, patches: RouteStatePatch[], revision: number) =>
      module.apply(
        scope,
        "test-route",
        actor === "human"
          ? { kind: "human", via: "local" }
          : { kind: "pea", thread: "test-thread" },
        patches,
        revision,
      ),
  };
}

test("document-scoped route documents are isolated and survive module recreation", async () => {
  const { store } = memoryStore();
  const first = workspace(store);
  const firstA = bind(first);
  expect(await firstA.apply("pea", [{ path: ["values", "a"], value: "A" }], 0)).toMatchObject({
    ok: true,
  });

  expect(await bind(first, documentB).read()).toBeNull();
  const second = workspace(store);
  const secondA = bind(second);
  expect((await secondA.read())?.doc).toMatchObject({ values: { a: "A" } });

  expect(
    await secondA.apply(
      "human",
      [
        {
          path: ["bindings", "profile"],
          value: { id: "profile-a", label: "Profile A" },
        },
      ],
      1,
    ),
  ).toMatchObject({ ok: true });
  const restarted = workspace(store);
  const reloaded = (await bind(restarted).read())?.doc as TestDocument;
  expect(reloaded.bindings.profile?.id).toBe("profile-a");

  expect(second.list()).toEqual([
    {
      route: "test-route",
      title: "Test Route",
      description: "A test collaborative route.",
    },
  ]);
});

test("concurrent authored edits serialize without losing either observed update", async () => {
  const memory = memoryStore();
  const started = deferred<void>(),
    release = deferred<void>();
  const store: RouteDocumentStore = {
    ...memory.store,
    setState: async (input) => {
      if ((input.value as { revision: number }).revision === 1) {
        started.resolve();
        await release.promise;
      }
      await memory.store.setState(input);
    },
  };
  const w = bind(workspace(store));
  const first = w.apply("pea", [{ path: ["count"], value: 1 }], 0);
  await started.promise;
  const second = w.apply("human", [{ path: ["values", "name"], value: "kept" }], 1);
  release.resolve();
  expect(await first).toMatchObject({ ok: true, revision: 1 });
  expect(await second).toMatchObject({ ok: true, revision: 2 });
  expect((await w.read())?.doc).toMatchObject({ count: 1, values: { name: "kept" } });
});

test("an authored-admission throw cannot persist the candidate Work", async () => {
  const route = registration();
  route.admit = async () => {
    throw Error("catalogue unavailable");
  };
  const w = bind(workspace(memoryStore().store, { registration: route }));
  await expect(w.apply("human", [{ path: ["count"], value: 1 }], 0)).rejects.toThrow(
    "catalogue unavailable",
  );
  expect(await w.read()).toBeNull();
});

test("human and Pea edits use the same schema and revision arbitration", async () => {
  const w = bind(workspace(memoryStore().store));
  expect(await w.apply("pea", [{ path: ["count"], value: 1 }], 0)).toMatchObject({
    ok: true,
    revision: 1,
  });
  expect(await w.apply("human", [{ path: ["values", "bad"], value: 42 }], 1)).toMatchObject({
    ok: false,
  });
  expect(await w.apply("human", [{ path: ["count"], value: 2 }], 1)).toMatchObject({
    ok: true,
    revision: 2,
  });
  expect((await w.read())?.doc).toMatchObject({ count: 2, values: {} });
});

test("stale Work edits never reach semantic admission; success returns its landed revision", async () => {
  const route = registration();
  const admit = vi.fn(async () => null);
  route.admit = admit;
  const w = bind(workspace(memoryStore().store, { registration: route }));
  expect(await w.apply("human", [{ path: ["count"], value: 1 }], 0)).toMatchObject({
    ok: true,
    revision: 1,
  });
  admit.mockClear();
  expect(await w.apply("pea", [{ path: ["count"], value: 2 }], 0)).toMatchObject({
    ok: false,
    code: "stale_revision",
  });
  expect(admit).not.toHaveBeenCalled();
  expect(await w.apply("pea", [{ path: ["count"], value: 2 }], 1)).toMatchObject({
    ok: true,
    revision: 2,
  });
  expect(admit).toHaveBeenCalledOnce();
});

// Command recovery and durable results belong to ActionJournal, exercised in host command-dependencies.test.ts.

test("resource stream publishes absent Work, an applied revision, and ends on abort", async () => {
  const module = workspace(memoryStore().store);
  const scopes = { observe: () => () => {} };
  const abort = new AbortController();
  const observe = observeResources(module, scopes);
  const url = "http://host/pe/resources?connection=work-bootstrap";
  const response = resourceResponse(new Request(url, { signal: abort.signal }), observe);
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(": open\n\n");
  const add = () =>
    updateResourceSubscriptions(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ add: [{ kind: "work", ...documentA }], remove: [] }),
      }),
      observe,
    );
  expect((await add()).status).toBe(200);
  expect(await readSse(reader)).toMatchObject({ kind: "snapshot", value: null });
  await bind(module).apply("human", [{ path: ["values", "sse"], value: "landed" }], 0);
  expect(await readSse(reader)).toMatchObject({
    kind: "snapshot",
    value: { revision: 1, doc: { values: { sse: "landed" } } },
  });
  abort.abort();
  await expect(reader.read()).rejects.toThrow("closed");
  expect((await add()).status).toBe(409);
});

function acksStream(module: RouteWorkspace, signal?: AbortSignal) {
  const url = `http://host/pe/resources?${new URLSearchParams({ keys: JSON.stringify([{ kind: "work-acks", work: documentA }]) })}`;
  const reader = resourceResponse(
    new Request(url, { signal }),
    observeResources(module, { observe: () => () => {} }),
  ).body!.getReader();
  return reader;
}

test("accepted writes reach a stream subscriber with the host's stamps; a Pea write is a distinct author", async () => {
  const module = workspace(memoryStore().store);
  const abort = new AbortController();
  const reader = acksStream(module, abort.signal);
  const write = bind(module);
  await write.apply("human", [{ path: ["values", "a"], value: "1" }], 0);
  await write.apply("pea", [{ path: ["values", "a"], value: "2" }], 1);
  const first = await readSse(reader);
  const second = await readSse(reader);
  expect(first).toMatchObject({
    kind: "event",
    value: {
      by: "human",
      base: 0,
      revision: 1,
      // Keyed Work history retains the entry footprint, including insertion/deletion.
      patches: [{ path: ["values", "a"], value: "1" }],
      inverse: [{ path: ["values", "a"] }],
    },
  });
  expect(second).toMatchObject({
    kind: "event",
    value: { by: "pea", press: null, base: 1, revision: 2 },
  });
  abort.abort();
});

test("a resubscription replays durable history beyond 100 accepted writes", async () => {
  const module = workspace(memoryStore().store);
  const write = bind(module);
  for (let revision = 0; revision < 3; revision++)
    await write.apply("pea", [{ path: ["count"], value: revision + 1 }], revision);
  const replay = acksStream(module);
  const revisions = [];
  for (let i = 0; i < 3; i++) revisions.push((await readSse(replay)).value as { revision: number });
  expect(revisions.map((value) => value.revision)).toEqual([1, 2, 3]);
  await replay.cancel();

  // Durable replay keeps the beginning even after more than 100 writes.
  for (let revision = 3; revision < 130; revision++)
    await write.apply("pea", [{ path: ["count"], value: revision + 1 }], revision);
  const late = acksStream(module);
  const first = (await readSse(late)).value as { revision: number; base: number };
  expect(first).toMatchObject({ base: 0, revision: 1 });
  await late.cancel();
});

test("a tail that overflows says gap with the count it dropped, then delivers what it kept", async () => {
  const module = workspace(memoryStore().store);
  const write = bind(module);
  for (let revision = 0; revision < 5; revision++)
    await write.apply("pea", [{ path: ["count"], value: revision + 1 }], revision);
  const url = `http://host/pe/resources?${new URLSearchParams({ keys: JSON.stringify([{ kind: "work-acks", work: documentA }]) })}`;
  const reader = resourceResponse(
    new Request(url),
    observeResources(module, { observe: () => () => {} }),
    { frameBytes: 1 << 20, worldEvents: 64, workAckEvents: 2, stallMs: 10_000, logFrames: 8 },
  ).body!.getReader();
  await module.view(documentA, documentA.route); // let durable hydration fill the mailbox
  expect(await readSse(reader)).toMatchObject({ kind: "gap", dropped: 3 });
  const kept = [(await readSse(reader)).value, (await readSse(reader)).value] as {
    revision: number;
  }[];
  expect(kept.map((value) => value.revision)).toEqual([4, 5]);
  await reader.cancel();
});

async function readSse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Record<string, unknown>> {
  const { value, done } = await reader.read();
  if (done || !value) throw new Error("Expected an SSE frame.");
  const data = new TextDecoder()
    .decode(value)
    .split("\n")
    .find((line) => line.startsWith("data: "))
    ?.slice(6);
  if (!data) throw new Error("Expected SSE data.");
  return JSON.parse(data) as Record<string, unknown>;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/* ── Addressless Work retains its exact document lifetime ─────────────────────── */

const draftKey = fixtureDocumentKey("project:unsaved:draft-1");
const savedKey = fixtureDocumentKey("project:file:c:/models/saved.rvt");
const unsaved = bindWork("test-route", draftKey);
const savedAs = bindWork("test-route", savedKey);
const lineageMove = { id: "save-as#1", from: draftKey, to: savedKey };

test("an unsaved document's Work keys by its SDK identity and never by the empty target", async () => {
  const { store, state } = memoryStore();
  const module = workspace(store);
  expect(
    await bind(module, unsaved).apply("human", [{ path: ["values", "a"], value: "A" }], 0),
  ).toMatchObject({ ok: true });
  expect(state.has(`${workKey(unsaved)}\0test-route`)).toBe(true);
  expect(state.has(`${workKey(bindWork("test-route", null))}\0test-route`)).toBe(false);
  // A second unsaved document in the same session shares nothing with the first.
  const other = bindWork("test-route", fixtureDocumentKey("project:unsaved:draft-2"));
  expect(await bind(module, other).read()).toBeNull();
});

test("Save As moves Work to the new SDK key once and silently", async () => {
  const { store, state } = memoryStore();
  const module = workspace(store);
  await bind(module, unsaved).apply("human", [{ path: ["values", "a"], value: "A" }], 0);

  const events: RouteWorkspaceEvent[] = [];
  module.subscribeUncaptured((event) => events.push(event));
  expect(await bind(module, savedAs).read()).toBeNull();
  await module.applyDocumentLineage([lineageMove], () => {});
  expect((await bind(module, savedAs).read())?.doc).toMatchObject({ values: { a: "A" } });
  // The migration is a move, not a copy, and says nothing on the event stream.
  expect(events).toEqual([]);
  expect(state.has(`${workKey(unsaved)}\0test-route`)).toBe(false);

  // Once. Work written at the destination afterwards is never overwritten by a re-read.
  await bind(module, savedAs).apply("human", [{ path: ["values", "b"], value: "B" }], 1);
  await bind(module, unsaved).apply("human", [{ path: ["values", "a"], value: "later" }], 0);
  expect((await bind(module, savedAs).read())?.doc).toMatchObject({ values: { a: "A", b: "B" } });
});

test("Save As refuses an occupied destination and keeps both Works accessible", async () => {
  const { store } = memoryStore();
  const module = workspace(store);
  await bind(module, unsaved).apply("human", [{ path: ["values", "a"], value: "unsaved" }], 0);
  await bind(module, savedAs).apply("human", [{ path: ["values", "a"], value: "addressed" }], 0);
  const publish = vi.fn();
  await expect(module.applyDocumentLineage([lineageMove], publish)).rejects.toThrow("occupied");
  expect(publish).not.toHaveBeenCalled();
  expect((await bind(module, savedAs).read())?.doc).toMatchObject({ values: { a: "addressed" } });
  expect((await bind(module, unsaved).read())?.doc).toMatchObject({ values: { a: "unsaved" } });
});

test("a failed Save As publication releases later Work calls", async () => {
  const module = workspace(memoryStore().store);
  await expect(
    module.applyDocumentLineage([lineageMove], () => {
      throw Error("roster commit failed");
    }),
  ).rejects.toThrow("roster commit failed");
  await expect(
    bind(module, savedAs).apply("human", [{ path: ["values", "a"], value: "A" }], 0),
  ).resolves.toMatchObject({ ok: true });
});

test("reads leave Work under its SDK key until the roster commits a Save As move", async () => {
  const { store } = memoryStore();
  const module = workspace(store);
  const draft = bindWork("test-route", fixtureDocumentKey("project:unsaved:draft"));
  const saved = bindWork("test-route", fixtureDocumentKey("project:file:c:/models/saved.rvt"));
  await bind(module, draft).apply("human", [{ path: ["values", "a"], value: "draft" }], 0);
  expect(await bind(module, saved).read()).toBeNull();
  await bind(module, saved).apply("human", [{ path: ["values", "a"], value: "saved" }], 0);
  expect((await bind(module, draft).read())?.doc).toMatchObject({ values: { a: "draft" } });
  expect((await bind(module, saved).read())?.doc).toMatchObject({ values: { a: "saved" } });
});

function feedSnapshot(module: RouteWorkspace) {
  return new Promise<
    import("../src/demand.ts").DemandValue<Awaited<ReturnType<RouteWorkspace["read"]>>>
  >((resolve) => {
    const stop = module.observe(
      documentA,
      documentA.route,
      (result) => {
        stop();
        resolve(result);
      },
      true,
      true,
    );
  });
}

test.each([
  { maxCount: 2, maxBytes: 1_000_000, from: 3 },
  { maxCount: 20, maxBytes: 0, from: 5 },
  { maxCount: 20, maxBytes: 100, from: 5 },
])(
  "host history is a bounded contiguous suffix ($maxCount/$maxBytes)",
  async ({ maxCount, maxBytes, from }) => {
    const store = memoryStore();
    const module = new RouteWorkspace({
      registrations: [registration()],
      store: store.store,
      workHistoryLimits: { maxCount, maxBytes },
    });
    for (let revision = 0; revision < 4; revision++)
      await module.write(
        documentA,
        documentA.route,
        { kind: "human", via: "local" },
        {
          kind: "apply",
          press: `p${revision}`,
          expectedRevision: revision,
          patches: [{ path: ["count"], value: revision + 1 }],
          label: `Count ${revision + 1}`,
        },
      );
    const acquired = await feedSnapshot(module);
    expect(acquired).toMatchObject({ value: { revision: 4, history: { from } } });
    if (!("value" in acquired) || !acquired.value?.history) throw Error("Missing history");
    expect(acquired.value.history.acks.map((ack) => ack.revision)).toEqual(
      from === 3 ? [3, 4] : [],
    );
    const persisted = [...store.state.values()][0] as { history: unknown[] };
    expect(persisted.history.length).toBe(from === 3 ? 2 : 0);
  },
);

test("a history gap keeps valid display rows and bounds undo to the contiguous suffix", async () => {
  const store = memoryStore();
  const module = workspace(store.store);
  const write = bind(module);
  for (let revision = 0; revision < 3; revision++)
    await write.apply("pea", [{ path: ["count"], value: revision + 1 }], revision);
  const [key, raw] = [...store.state.entries()][0]!;
  const saved = raw as { history: unknown[] };
  saved.history.splice(1, 1);
  store.state.set(key, saved);
  const reopened = workspace(store.store);
  expect(await feedSnapshot(reopened)).toMatchObject({
    value: { revision: 3, doc: { count: 3 }, history: { from: 3, acks: [{ revision: 3 }] } },
  });
  expect(
    (await reopened.documentWorkHistory(documentA.target)).map(({ revision }) => revision),
  ).toEqual([1, 3]);
});

test("an admitted live-only ack subscription never floods the transport with historical events", async () => {
  const module = workspace(memoryStore().store);
  const write = bind(module);
  for (let revision = 0; revision < 130; revision++)
    await write.apply("pea", [{ path: ["count"], value: revision + 1 }], revision);
  const seen: unknown[] = [];
  const stop = module.observeAccepted(documentA, (ack) => seen.push(ack), undefined, false);
  await module.view(documentA, documentA.route);
  expect(seen).toEqual([]);
  await write.apply("pea", [{ path: ["count"], value: 131 }], 130);
  expect(seen).toMatchObject([{ revision: 131 }]);
  stop();
});

test("a write racing feed acquisition is delivered exactly once", async () => {
  const module = workspace(memoryStore().store);
  const revisions: number[] = [];
  const release = module.observeFeed(
    documentA,
    (raw) => {
      const value = raw as { history: { acks: { revision: number }[] } } | null;
      if (value) revisions.push(...value.history.acks.map((ack) => ack.revision));
    },
    (ack) => revisions.push(ack.revision),
    (error) => {
      throw error;
    },
  );
  await bind(module).apply("human", [{ path: ["count"], value: 1 }], 0);
  await vi.waitFor(() => expect(revisions).toEqual([1]));
  release();
});

test("a registration removed before serialized feed acquisition fails terminally", async () => {
  const module = new RouteWorkspace({ registrations: [], store: memoryStore().store });
  const unregister = module.register(registration());
  const snapshot = vi.fn();
  const ack = vi.fn();
  const failure = deferred<unknown>();
  const stop = module.observeFeed(documentA, snapshot, ack, failure.resolve);
  unregister();
  expect(await failure.promise).toEqual({
    kind: "failed",
    code: "WorkRouteUnregistered",
    message: "route no longer registered",
  });
  expect(snapshot).not.toHaveBeenCalled();
  expect(ack).not.toHaveBeenCalled();
  stop();
});

test("metadata without an admitted schema is refused before creating Work", async () => {
  const { store } = memoryStore();
  const module = workspace(store);
  expect(
    await module.write(
      documentA,
      "test-route",
      { kind: "human", via: "local" },
      {
        kind: "apply",
        press: "untyped-meta",
        expectedRevision: 0,
        patches: [{ path: ["count"], value: 1 }],
        meta: { row: "one" },
      },
    ),
  ).toMatchObject({ ok: false, kind: "refused", code: "invalid_meta" });
  expect(await module.read(documentA, "test-route")).toBeNull();
});

const cellSpec = {
  route: "test-route",
  title: "Cells",
  description: "Staged cells.",
  schema: z.object({
    esp: z
      .record(
        z.string(),
        draftCellSchema(z.object({ inWg: z.number(), source: z.string().optional() })),
      )
      .default({}),
  }),
} satisfies RouteStateSpec<z.ZodType>;

test("seed preflight refuses invalid route-level fields without creating Work", async () => {
  const routes = workspace(memoryStore().store);
  expect(() => routes.validateSeed(documentA, { count: "wrong" })).toThrow();
  expect(await routes.readUncaptured(documentA, "test-route")).toBeNull();
});

test("a publish seed cannot name its own author: every seeded cell is stamped with the caller", async () => {
  for (const { by, supplied } of [
    { by: "human", supplied: false },
    { by: "pea", supplied: true },
    { by: "pea", supplied: false },
  ] as const) {
    const routes = workspace(memoryStore().store, { registration: { spec: cellSpec } });
    const actor =
      by === "human"
        ? ({ kind: "human", via: "local" } as const)
        : ({ kind: "pea", thread: "test-thread" } as const);
    const seed = {
      esp: { a: { edit: { value: { inWg: 1 }, ...(supplied ? { by: "human" } : {}) } } },
    };
    if (supplied) {
      await expect(routes.start(documentA, seed, actor)).rejects.toThrow();
      expect(await routes.readUncaptured(documentA, "test-route")).toBeNull();
      continue;
    }
    // work.start preflights this same seed before publishing with its admitted caller.
    routes.validateSeed(documentA, seed);
    expect(await routes.start(documentA, seed, actor)).toMatchObject({
      ok: true,
      doc: { esp: { a: { edit: { by, base: 0 } } } },
      write: { kind: "publish", actor: { kind: by }, eventScope: { document: documentA.target } },
    });
    expect(await routes.readUncaptured(documentA, "test-route")).toMatchObject({
      doc: { esp: { a: { edit: { by } } } },
    });
  }
});

test("a legacy history row leaves the stored document and its staged edits intact", async () => {
  const doc = { esp: { a: { edit: { value: { inWg: 1 }, by: "human", base: 0 } } } };
  const current = {
    key: documentA,
    kind: "apply",
    by: "human",
    actor: { kind: "human", via: "local" },
    eventScope: { document: documentA.target },
    press: "p2",
    base: 1,
    revision: 2,
    patches: [],
    inverse: [],
    undoable: true,
    at: 100,
  };
  const { actor: _, ...missingActor } = current;
  const { eventScope: __, ...old } = missingActor;
  const bytes = JSON.stringify({
    version: 1,
    schemaVersion: 1,
    revision: 2,
    doc,
    history: [
      { write: { ...old, base: 0, revision: 1 }, after: doc },
      { write: current, after: doc },
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), "pe-work-history-"));
  try {
    const file = join(dir, "work.json");
    writeFileSync(file, bytes);
    const routes = workspace(
      {
        ...memoryStore().store,
        getState: async () => JSON.parse(readFileSync(file, "utf8")),
      },
      { registration: { spec: cellSpec } },
    );
    expect(await routes.viewUncaptured(documentA, documentA.route)).toMatchObject({
      revision: 2,
      doc,
      history: { from: 2, acks: [current] },
    });
    expect(await routes.documentWorkHistory(documentA.target)).toEqual([current]);
    expect(workWriteAckSchema.safeParse(missingActor).success).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refused stored Work is set aside with one reason that lists each staged row once, unstamped rows without invented provenance", async () => {
  const { store } = memoryStore(),
    reasons: (string | undefined)[] = [];
  const recording: RouteDocumentStore = {
    ...store,
    setState: async (input) => {
      if (input.value == null) reasons.push(input.reason);
      return store.setState(input);
    },
  };
  const routes = workspace(recording, { registration: { spec: cellSpec } });
  await store.setState({
    targetKey: workKey(documentA),
    route: "test-route",
    value: {
      version: 1,
      schemaVersion: 99,
      revision: 3,
      doc: {
        esp: {
          legacy: { edit: { value: { inWg: 0.4 } } },
          cited: { edit: { value: { inWg: 1, source: "submittal p3" }, by: "pea" } },
          torn: { edit: { value: "not a drop" } },
          bare: {},
        },
        writeIntent: { edit: { value: { walk: 1 } } },
      },
    },
  });
  expect(await routes.readUncaptured(documentA, "test-route")).toBeNull();
  expect(reasons).toHaveLength(1);
  const reason = reasons[0]!;
  expect(reason).toContain("Set aside 4 staged rows");
  expect(reason).toMatch(/^Set aside 4 staged rows of test-route: /);
  for (const row of [
    "esp/legacy by nobody;",
    "esp/cited by pea source submittal p3;",
    "esp/torn by nobody;",
    "writeIntent by nobody.",
  ])
    expect(reason.split(row)).toHaveLength(2);
  expect(reason).not.toContain("bare");
});

test.each([{ value: { inWg: 0.4 } }, { value: { cfm: 100, source: "legacy" }, by: "pea" }])(
  "one invalid cell preserves its valid neighbor, retains original bytes once, and blocks fallback: %j",
  async (bad) => {
    const { store } = memoryStore(),
      reasons: (string | undefined)[] = [];
    const recording: RouteDocumentStore = {
      ...store,
      setState: async (input) => {
        if (input.value == null) reasons.push(input.reason);
        return store.setState(input);
      },
    };
    const spec = {
      ...cellSpec,
      schema: z.object({
        esp: z.record(z.string(), draftCellSchema(z.object({ inWg: z.number() }))).default({}),
      }),
    };
    const routes = workspace(recording, { registration: { spec } });
    await store.setState({
      targetKey: workKey(documentA),
      route: "test-route",
      value: {
        version: 1,
        schemaVersion: 1,
        revision: 3,
        doc: {
          esp: { stamped: { edit: { value: { inWg: 1 }, by: "human" } }, legacy: { edit: bad } },
        },
      },
    });
    const original = await store.getState({ targetKey: workKey(documentA), route: "test-route" });
    let kept: unknown;
    recording.setState = async (input) => {
      if (input.value == null) {
        kept = await store.getState(input);
        reasons.push(input.reason);
      }
      return store.setState(input);
    };
    const read = await routes.readUncaptured(documentA, "test-route");
    expect(read).toMatchObject({
      doc: {
        esp: {
          stamped: { edit: { value: { inWg: 1 }, by: "human" } },
          legacy: { invalid: expect.any(String) },
        },
      },
    });
    expect(kept).toEqual(original);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]!.split("esp/legacy by")).toHaveLength(2);
    expect(reasons[0]).not.toContain("esp/stamped");
    const cell = (read!.doc as { esp: { legacy: { invalid: string } } }).esp.legacy;
    expect(
      resolveValue({
        Work: { value: cell, author: null, ref: "work:test-route/esp/legacy" },
        firm: { value: { invalid: "fallback" }, author: null, ref: "firm" },
      }),
    ).toMatchObject({ status: "invalid", source: "Work" });
    expect(
      await workspace(recording, { registration: { spec } }).readUncaptured(
        documentA,
        "test-route",
      ),
    ).toEqual(read);
    expect(reasons).toHaveLength(1);
    expect(
      await routes.apply(
        documentA,
        "test-route",
        { kind: "pea", thread: "test-thread" },
        [{ path: ["esp", "stamped", "edit"], value: { value: { inWg: 2 } } }],
        3,
      ),
    ).toMatchObject({
      ok: true,
      doc: { esp: { legacy: cell, stamped: { edit: { value: { inWg: 2 }, by: "pea" } } } },
    });
  },
);

test("caller seeds, edits and trusted publication cannot forge invalid cells", async () => {
  const routes = new RouteWorkspace({
    registrations: [{ spec: cellSpec }],
    store: memoryStore().store,
    publicationActor: () => ({ kind: "pea", thread: "test-thread" }),
  });
  await expect(
    routes.start(
      documentA,
      { esp: { a: { invalid: "forged" } } },
      { kind: "pea", thread: "test-thread" },
    ),
  ).rejects.toThrow("invalid markers");
  for (const patch of [
    { path: ["esp", "a"], value: { invalid: "forged" } },
    { path: ["esp", "a", "invalid"], value: "forged" },
  ]) {
    expect(
      await routes.apply(
        documentA,
        "test-route",
        { kind: "pea", thread: "test-thread" },
        [patch],
        0,
      ),
    ).toMatchObject({
      ok: false,
    });
    expect(await routes.publish(documentA, "test-route", [patch], 0)).toMatchObject({ ok: false });
  }
});

test("typed caller cell patches admit a value without by and refuse host metadata", () => {
  type Patch = import("../../agent-contracts/src/route-kernel-bodies.ts").WorkPatch<
    typeof cellSpec.schema
  >;
  const patch = { path: ["esp", "a", "edit"], value: { value: { inWg: 1 } } } satisfies Patch;
  // @ts-expect-error Caller patches cannot choose the host stamp.
  const forged: Patch = { path: ["esp", "a", "edit"], value: { value: { inWg: 1 }, by: "human" } };
  expect(patch.value).not.toHaveProperty("by");
  expect(forged.value).toHaveProperty("by");
});

test("a record with more rows than one notice holds names how many it left to the kept bytes", async () => {
  const { store } = memoryStore(),
    reasons: (string | undefined)[] = [];
  const recording: RouteDocumentStore = {
    ...store,
    setState: async (input) => {
      if (input.value == null) reasons.push(input.reason);
      return store.setState(input);
    },
  };
  const esp = Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => [`unit-${i}`, { edit: { value: { inWg: 1 } } }]),
  );
  await store.setState({
    targetKey: workKey(documentA),
    route: "test-route",
    value: { version: 1, schemaVersion: 99, revision: 3, doc: { esp } },
  });
  expect(
    await workspace(recording, { registration: { spec: cellSpec } }).readUncaptured(
      documentA,
      "test-route",
    ),
  ).toBeNull();
  expect(reasons[0]).toMatch(
    /^Set aside 60 staged rows of test-route: esp\/unit-0 by nobody; .*; and \d+ more in the kept bytes\. /,
  );
  expect(reasons[0]!.indexOf("schemaVersion")).toBeLessThan(450);
});
