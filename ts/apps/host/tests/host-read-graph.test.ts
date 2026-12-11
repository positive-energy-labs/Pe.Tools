import { feedDep } from "@pe/host-contracts/agent/feed";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { elementSubject } from "@pe/ducts-domain/work-subject";
import { rm, writeFile, open, readFile, readdir, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { takeoffCaptureSchema, takeoffSnapshotInput } from "@pe/rooms-contract/takeoffs";

import { canonicalJson, HostNativeRead } from "@pe/host-internal/native-read";
import { historyPointSchema, statelessReadResponse } from "@pe/host-contracts/agent";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { History } from "../src/reads/history.ts";
import { hostFile } from "@pe/host-internal/product";
import { product as rooms } from "@pe/rooms-contract/product";
import { feedEventOf } from "../src/feed.ts";
import { nativeRead } from "@pe/host-internal/reads/evaluator";
import { registeredReads } from "../src/reads/routes.ts";
import { familiesViewArgs } from "@pe/host-contracts/agent";
import { evaluate, read, leaf, RefusedPartition } from "@pe/host-internal/reads/evaluator";
import { FIRM_SEED } from "@pe/ducts-host/ducts-inputs";
import { BridgeError } from "@pe/host-internal/dispatch";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { CurrentInputConsumption, type ReadSetId } from "@pe/host-internal/input-occurrence";
import { HostInputReadSets } from "../src/input-occurrence.ts";
import { openRecordingWriter, openRecordingReader } from "../src/native-recording.ts";
import { hostNativeReadFor } from "../src/recorded-native-read.ts";
import { type HostInputLane } from "@pe/host-internal/input-recording";
import { settle } from "./effect-test.ts";
import { pea } from "./callers.ts";
import {
  fixture,
  ref,
  target,
  who,
  scope,
  path,
  key,
  gate,
  identity,
  bounds,
  snapshot,
} from "./host-read-graph.test-support.ts";
import { subjectCode, type UniqueId } from "@pe/host-contracts/agent";
const fanCode = (row: { uniqueId: string; portIndex: number }) =>
  subjectCode({ keyKind: "UniqueId", key: row.uniqueId as UniqueId, sub: { port: row.portIndex } });

test("the HTTP read graph resolves a browser document key and refuses duplicate opens", async () => {
  const key = fixtureDocumentKey(path);
  const row = {
    openId: "model",
    key,
    fence: null,
    address: path,
    title: "Chadds",
    isFamilyDocument: false,
    isActive: true,
    projectHome: null,
  };
  let documents = [row];
  const f = await fixture(false, {
    list: () =>
      Effect.succeed({
        sessions: [
          {
            sessionId: "spike",
            connected: true,
            openDocumentCount: documents.length,
            openDocuments: documents,
          },
        ],
      }),
  });
  const target = { kind: "document", key };
  const probe = () => f.probe({ read: "fans.calc", args: { target, fan: [], calcPath: "" } });
  try {
    const current = await probe();
    expect(current.status, await current.clone().text()).toBe(200);
    expect(await current.json()).toMatchObject({
      deps: expect.arrayContaining([feedDep.document(key)]),
    });
    const nativeCalls = f.nativeCalls;
    documents = [row, { ...row, openId: "other-open" }];
    const ambiguous = await probe();
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toMatchObject({ problem: "ambiguous" });
    documents = [];
    const closed = await probe();
    expect(closed.status).toBe(409);
    expect(await closed.json()).toMatchObject({ problem: "document-closed" });
    expect(f.nativeCalls).toBe(nativeCalls);
  } finally {
    await f.close();
  }
});

test("HTTP document targets normalize once before generated native handles and preserve the mark fence", async () => {
  const tables = nativeRead("ducts.tables");
  const definition = read("test.document-target", {
    input: familiesViewArgs,
    output: tables.output,
    run: (ctx, args) =>
      ctx.read(tables, {
        role: "acquire",
        target: { kind: "document" as const, key: args.target },
        request: { ids: [] },
      }),
  });
  const unregister = registeredReads.register({ document: definition });
  const f = await fixture();
  try {
    for (const target of [ref]) {
      const response = await f.probe({ read: definition.name, args: { target } });
      const body = (await response.json()) as { deps: string[] };
      expect(response.status, JSON.stringify(body)).toBe(200);
      // The native take and its mark fence both bind the normalized document.
      expect(body.deps).toContain(feedDep.document(ref));
    }
    const calls = f.nativeCalls;
    const denied = await f.probe({ read: definition.name, args: { target: { kind: "host" } } });
    expect(denied.status).not.toBe(200);
    expect(f.nativeCalls).toBe(calls);
    for (const target of [
      { kind: "session", session: "spike" },
      { kind: "document", key: { session: "spike" } },
    ]) {
      const refused = await f.probe({ read: definition.name, args: { target } });
      expect(refused.status).not.toBe(200);
      expect(f.nativeCalls).toBe(calls);
    }
    expect(() => nativeRead("ducts.apply")).toThrow("Read/Read");
  } finally {
    unregister();
    await f.close();
  }
});

test("a live document read's ranOn names the exact opening its native reply confirmed", async () => {
  const f = await fixture();
  const fans = () => f.probe({ read: "fans.calc", args: { target: ref, fan: [], calcPath: "" } });
  const ranOnOf = async (response: Response) => {
    expect(response.status, await response.clone().text()).toBe(200);
    return statelessReadResponse(z.unknown()).parse(await response.json()).ranOn;
  };
  try {
    const before = await ranOnOf(await fans());
    expect(before).toEqual({
      kind: "live",
      capturing: false,
      document: { key: ref, fence: fixtureFence({ openId: "model" }) },
    });
    // A reopen moves the fence: the new read stamps the new opening, the earlier answer keeps its own.
    f.reopen("reopened");
    const after = await ranOnOf(await fans());
    expect(after).toEqual({
      kind: "live",
      capturing: false,
      document: { key: ref, fence: fixtureFence({ openId: "reopened" }) },
    });
    expect(before).toMatchObject({ document: { fence: { openId: "model" } } });
  } finally {
    await f.close();
  }
});

test("an unretained native document read stamps the opening its reply confirmed", async () => {
  const options = nativeRead("revit.catalog.field-options");
  const definition = read("test.unretained-document", {
    input: familiesViewArgs,
    output: options.output,
    run: (ctx, args) =>
      ctx.read(options, {
        target: { kind: "document" as const, key: args.target },
        request: { key: "parameter-identities" },
      }),
  });
  const unregister = registeredReads.register({ document: definition });
  const f = await fixture();
  try {
    const response = await f.probe({ read: definition.name, args: { target: ref } });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toHaveProperty("ranOn", {
      kind: "live",
      capturing: false,
      document: { key: ref, fence: fixtureFence({ openId: "model" }) },
    });
  } finally {
    unregister();
    await f.close();
  }
});

test("a read that touches no document opening names none on ranOn", async () => {
  const tables = nativeRead("ducts.tables");
  const session = read("test.session-only", {
    input: familiesViewArgs,
    output: tables.output,
    run: (ctx, args) =>
      ctx.read(tables, {
        role: "acquire",
        target: { kind: "document" as const, key: args.target },
        request: { ids: [] },
      }),
  });
  const pure = read("test.host-only", { input: z.object({}), output: z.number(), run: () => 1 });
  const unregister = registeredReads.register({ session, pure });
  const f = await fixture();
  try {
    for (const body of [
      { read: session.name, args: { target: ref } },
      { read: pure.name, args: {} },
    ]) {
      const response = await f.probe(body);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toHaveProperty("ranOn", {
        kind: "live",
        capturing: false,
      });
    }
  } finally {
    unregister();
    await f.close();
  }
});

test("History keeps its own recorded references of each answer", async () => {
  const f = await fixture(true);
  const publish = async (fan: string[] = []) => {
    const response = await f.request(
      new Request("http://host/pe/reads/value", {
        method: "POST",
        body: JSON.stringify({ read: "fans.calc", args: { target: ref, fan, calcPath: "" } }),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  try {
    const first = await publish();
    const point = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    const fan = first.value.fans.rows.find((row: { mark: string }) => row.mark === "MUAS-1");
    const next = await publish([fanCode(fan)]);
    expect(next.evaluation).not.toBe(first.evaluation);
    const later = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    expect(later.history.publications).toHaveLength(1);
    expect(later.history.publications[0]!.evaluation).toBe(next.evaluation);
    const reader = await settle(openRecordingReader(join(f.dir, "recording"), identity, bounds));
    const cold = new History(reader, settle);
    const calls = f.nativeCalls;
    expect(await cold.publication(point.id, "fans.calc", "fans.calc")).toEqual(first);
    expect(await cold.publication(later.id, "fans.calc", "fans.calc")).toEqual(next);
    expect(f.nativeCalls).toBe(calls);
  } finally {
    await f.close();
  }
});

test("History reopens the host's exact answer after newer answers, with no live fill", async () => {
  const f = await fixture(true);
  try {
    const first = await f.send([]);
    const listed = await f.history(`?document=${encodeURIComponent(path)}`);
    expect(listed.points, listed.problem).toHaveLength(1);
    expect(
      (await f.history(`?document=${encodeURIComponent(path.toUpperCase())}`)).points,
    ).toHaveLength(0);
    const point = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    const fan = first.value.fans.rows.find((row) => row.mark === "MUAS-1")!;
    const next = await f.send([fanCode(fan)]);
    expect(next.evaluation).not.toBe(first.evaluation);
    const calls = f.nativeCalls;
    const opened = await f.send([], undefined, point.id);
    expect(opened).toEqual(first);
    expect(f.nativeCalls).toBe(calls);
    const stored = await f.history(`?at=${point.id}`);
    expect(stored.work.length).toBeGreaterThan(0);
    const reader = await settle(openRecordingReader(join(f.dir, "recording"), identity, bounds));
    const cold = new History(reader, settle);
    expect(await cold.publication(point.id, "fans.calc", "fans.calc")).toEqual(first);
    await expect(cold.publication(point.id, "never-published", "fans.calc")).rejects.toThrow(
      "never published",
    );
    // Another args key of the same pane was never kept at this point.
    await expect(
      cold.publication(point.id, "fans.calc", "fans.calc", "another-args-key"),
    ).rejects.toThrow("never published");
    expect(() => cold.capture(fixtureDocumentKey(path))).toThrow();
    f.changed();
    // The mark's `document:` fact lands after its quiet burst; History reads the fact, not the mark.
    await vi.waitFor(() =>
      expect(
        f.timelineLog
          .read(next.seq)
          .entries.some(({ event }) => feedEventOf(event)?.dep === feedDep.document(ref)),
      ).toBe(true),
    );
    const stale = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    expect(stale.history.publications[0]!.state).toBe("refresh-needed");
    expect((await cold.publication(point.id, "fans.calc", "fans.calc")) as object).toEqual(first);
  } finally {
    await f.close();
  }
}, 60_000);

test("F1 a shared read outlives the caller that started it; only an equal caller on a non-capturing lane shares it", async () => {
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
  for (const capture of [false, true]) {
    const f = await fixture(capture);
    let hold: ReturnType<typeof gate> | undefined;
    try {
      const roster = await f.send([]);
      const row = roster.value.fans.rows.find((row) => row.mark === "MUAS-1")!;
      const body = { read: "fans.calc", args: { target: ref, fan: [fanCode(row)], calcPath: "" } };
      hold = f.holdNative();
      const leaving = new AbortController();
      const first = f.probe(body, { signal: leaving.signal });
      await hold.entered.promise;
      await settled();
      const before = f.nativeCalls;
      const joined = f.probe(body);
      await settled();
      const afterJoin = f.nativeCalls;
      // An equal caller joins the held evaluation and takes nothing; a capturing lane records each
      // read set apart, so there it runs its own.
      if (capture) expect(afterJoin, "capture: an equal read shared").toBeGreaterThan(before);
      else expect(afterJoin, "an equal read ran its own evaluation").toBe(before);
      // Another caller never takes this caller's evaluation (its History is its own to settle, so
      // the capturing lane leaves it out).
      const other = capture ? undefined : f.probe(body, { caller: pea("isolated") });
      await settled();
      if (other)
        expect(f.nativeCalls, "another caller shared the evaluation").toBeGreaterThan(afterJoin);
      // The caller that started a shared evaluation leaves (a StrictMode remount, a refresh) and
      // its request closes its own inputs; a waiter still subscribed answers, never 409.
      if (!capture) leaving.abort(Error("left"));
      hold.release.resolve();
      await first.catch(() => null);
      for (const response of await Promise.all([joined, ...(other ? [other] : [])]))
        expect(response.status, `capture=${capture}: ${await response.clone().text()}`).toBe(200);
      // A capturing lane records each answer after it answers; let History land before closing.
      if (capture) await f.history("", { kind: "captured", document: path });
    } finally {
      hold?.release.resolve();
      await f.close();
    }
  }
}, 60_000);

test("F2 a Work, firm criteria or document mark change during a multi-read Fans evaluation never answers with the old inputs", async () => {
  let answered = 0;
  for (const cause of ["work", "firm", "mark", "same-ms-mark", "all"]) {
    const f = await fixture();
    let hold: ReturnType<typeof gate> | undefined;
    try {
      const roster = await f.send([]);
      const row = roster.value.fans.rows.find((row) => row.mark === "MUAS-1")!;
      const selected = [fanCode(row)];
      const before = await f.send(selected);
      hold = f.holdNative();
      const pending = f.probe({
        read: "fans.calc",
        args: { target: ref, fan: selected, calcPath: "" },
      });
      await hold.entered.promise;
      if (cause === "work" || cause === "all") {
        const staged = await f.workspace.apply(
          key("fans"),
          "fans",
          { kind: "human", via: "local" },
          [
            {
              path: [
                "flows",
                elementSubject(snapshot.nodes.find((node) => node.kind === "terminal")!),
                "edit",
              ],
              value: { value: 321 },
            },
          ],
          0,
        );
        expect(staged.ok).toBe(true);
      }
      if (cause === "firm" || cause === "all")
        await writeFile(
          join(f.dir, "Settings", "ducts.json"),
          JSON.stringify({
            ...FIRM_SEED,
            criteria: { ...FIRM_SEED.criteria, terminalDropInWg: 0.4 },
          }),
        );
      if (cause === "mark" || cause === "same-ms-mark" || cause === "all")
        f.changed(cause === "same-ms-mark");
      hold.release.resolve();
      const response = await pending;
      const result = await response.json();
      // The door re-reads a raced input; past its retries it refuses rather than answer stale,
      // naming the seq and deps it took so its reader re-reads on the fact that raced it.
      if (response.status !== 200) {
        expect(response.status, `${cause}: ${JSON.stringify(result)}`).toBe(409);
        expect(result.problem).toBe("read.refresh-needed");
        expect(result.read.seq, cause).toBeTypeOf("number");
        expect(result.read.deps, cause).toContain(feedDep.document(ref));
        continue;
      }
      answered++;
      const after = await f.send(selected);
      expect(result.value, cause).toEqual(after.value);
      if (cause !== "mark" && cause !== "same-ms-mark")
        expect(result.value, `${cause} moved the answer`).not.toEqual(before.value);
    } finally {
      hold?.release.resolve();
      await f.close();
    }
  }
  // A door that refused every race would pass the loop above without proving a re-read answers.
  expect(answered, "no cause re-read to an answer").toBeGreaterThan(0);
}, 60_000);

test("F3 three native batches retain the middle refusal on offline replay; no live bridge is constructed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "host-read-refused-"));
  const writer = await settle(
    openRecordingWriter(stateFixture(join(dir, "recording")), identity, bounds),
  );
  let liveCalls = 0,
    poison = 0;
  const batch = leaf("native-batch", z.array(z.number()), z.array(z.number()), "immutable", false);
  const definition = read("three-batches", {
    input: z.null(),
    output: z.array(z.array(z.number())),
    async run(ctx) {
      return [
        ...(await ctx.collect([1, 2, 3], {
          read: batch,
          args: (keys) => [...keys],
          batch: 1,
          covered: (keys) => keys,
        })),
      ];
    },
  });
  const make = (lane: HostInputLane) => {
    const live = Layer.unwrap(
      Effect.sync(() => {
        if (lane.kind !== "live") {
          poison++;
          throw Error("Live bridge constructed by offline replay");
        }
        return Layer.succeed(HostNativeRead, {
          resolve: () => Effect.die("not requested"),
          read: (request) => {
            liveCalls++;
            const id = (request.input as { selector: { systemIds: number[] } }).selector
              .systemIds[0]!;
            if (id === 2)
              return Effect.fail(
                new BridgeError("Partition 2 refused", 409, { notDispatched: true }),
              );
            return Effect.succeed({
              value: Schema.decodeUnknownSync(Schema.Json)({
                ...snapshot,
                systems: [
                  {
                    ...snapshot.systems[0],
                    id,
                    name: `system-${id}`,
                    classification: "Supply Air",
                    criticalPath: [],
                    sections: [],
                  },
                ],
              }),
              nativeRequestId: `batch-${id}`,
              actualTarget: target,
              freshness: { freshnessGeneration: "g1" },
              cost: {},
              outcome: "committed" as const,
            });
          },
        });
      }),
    );
    return HttpRouter.toWebHandler(
      Layer.unwrap(
        Effect.gen(function* () {
          const native = yield* HostNativeRead,
            sets = yield* HostInputReadSets;
          return HttpRouter.add("POST", "/probe", (request) =>
            Effect.gen(function* () {
              const body = yield* request.json;
              const selected = z.object({ readSet: z.string().nullable() }).parse(body).readSet;
              const root = yield* sets.open(
                { key: definition.name, input: null, scope: canonicalJson(scope) },
                selected as ReadSetId | null,
              );
              const context =
                yield* Effect.context<
                  import("@pe/host-internal/request-contracts").RequestIdentity
                >();
              const run = <A, E>(
                effect: Effect.Effect<
                  A,
                  E,
                  import("@pe/host-internal/request-contracts").RequestIdentity
                >,
              ) =>
                settle(Effect.provide(effect, Context.add(context, CurrentInputConsumption, root)));
              try {
                // The Value itself, refusal and all: the door would refuse it as incomplete.
                const result = yield* Effect.promise(() =>
                  evaluate(definition, null, {
                    evaluation: root.id,
                    origin:
                      lane.kind === "live"
                        ? { kind: "live", capturing: true }
                        : { kind: "fixture", name: lane.kind },
                    revision: () => 0,
                    take: async (_name, raw) => {
                      const ids = z.array(z.number()).parse(raw);
                      try {
                        const result = await run(
                          native.read({
                            key: "ducts.snapshot.walk",
                            input: { selector: { kind: "systems", systemIds: ids } },
                            scope,
                          }),
                        );
                        return nativeResponseSchema("ducts.snapshot.walk")
                          .parse(result.value)
                          .systems.map((system) => system.id);
                      } catch (error) {
                        if (error instanceof BridgeError && error.outcome === "refused")
                          throw new RefusedPartition(error.message);
                        throw error;
                      }
                    },
                  }),
                );
                yield* root.seal;
                return HttpServerResponse.jsonUnsafe(result);
              } finally {
                yield* root.close;
              }
            }),
          );
        }),
      ).pipe(
        Layer.provide(hostNativeReadFor(lane, live)),
        Layer.provide(HostInputReadSets.layer(lane)),
      ),
      { disableLogger: true },
    );
  };
  const send = async (web: ReturnType<typeof make>, readSet: string | null) => {
    const response = await web.handler(
      new Request("http://host/probe", { method: "POST", body: JSON.stringify({ readSet }) }),
      Context.make(RequestIdentity, admittedRequestIdentity(who, scope)),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  let live: ReturnType<typeof make> | undefined, replay: ReturnType<typeof make> | undefined;
  try {
    live = make({ kind: "live", captureStore: writer });
    const before = await send(live, null);
    expect(before.evaluation).not.toBe(before.inputs);
    expect(before.coverage).toEqual({
      requested: ["1", "2", "3"],
      covered: ["1", "3"],
      unknown: [],
      refused: [{ keys: ["2"], reason: "Partition 2 refused" }],
    });
    expect(liveCalls).toBe(3);
    await live.dispose();
    live = undefined;
    const reader = await settle(openRecordingReader(join(dir, "recording"), identity, bounds));
    replay = make({ kind: "recording", recordingStore: reader, at: null });
    const after = await send(replay, before.inputs);
    expect(after.evaluation).toBe(before.evaluation);
    expect(after.data).toEqual(before.data);
    expect(after.coverage).toEqual(before.coverage);
    expect(after.trace).toEqual(before.trace);
    expect(poison).toBe(0);
    expect(liveCalls).toBe(3);
  } finally {
    await live?.dispose();
    await replay?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTP retention reuses an open capture, rebuilds rejected bytes, and refuses valid conflicting evidence", async () => {
  // The rooms product's own leaf: one leaf name has one dep.
  const retained = hostFile(rooms, "takeoff-capture", false);
  const definition = read("test.capture-retain", {
    input: takeoffSnapshotInput,
    output: takeoffCaptureSchema,
    run: (ctx, args) => ctx.read(retained, args),
  });
  const unregister = registeredReads.register({ capture: definition });
  const f = await fixture(false, {
    read: () => {
      throw Error("Retention requires no native dispatch");
    },
    inventory: {
      sessions: [
        {
          sessionId: "spike",
          connected: true,
          openDocumentCount: 1,
          openDocuments: [
            {
              openId: "model",
              key: ref,
              fence: fixtureFence({ openId: "model" }),
              title: "Chadds",
              address: path,
              isFamilyDocument: false,
              isActive: true,
              projectHome: null,
            },
          ],
        },
      ],
    },
  });
  const args = {
    target: ref,
    views: [],
    snapshot: {
      reading: { at: path, version: "same", observedAt: "2026-11-07T00:00:00.000Z" },
      snapshot: {
        status: {
          systems: [],
        },
        zoneFrs: [],
        regionsByZone: {},
      },
    },
  };
  let reader: Awaited<ReturnType<typeof open>> | undefined;
  const answer = async () => {
    const response = await f.probe({ read: definition.name, args });
    return { status: response.status, body: await response.json() };
  };
  const retain = async () => {
    const { status, body } = await answer();
    expect(status, JSON.stringify(body)).toBe(200);
    return body;
  };
  try {
    const raced = await Promise.all([retain(), retain()]);
    const first = raced[0];
    expect(raced[1].value).toEqual(first.value);
    const blobsRoot = join(f.dir, "captures", "blobs", "sha256");
    const listBlobs = async () =>
      (await readdir(blobsRoot, { recursive: true })).filter(
        (entry) => entry.includes("/") || entry.includes("\\"),
      );
    const files = await listBlobs();
    expect(files).toHaveLength(1);
    const file = join(blobsRoot, files[0]!);
    const bytes = await readFile(file);
    // Detect replacement even when Node's reader shares delete access on Windows.
    await utimes(file, new Date(1000), new Date(1000));
    reader = await open(file, "r");
    const before = await stat(file, { bigint: true });
    const second = await retain();
    expect(second.value).toEqual(first.value);
    const after = await stat(file, { bigint: true });
    expect(after.ino, "same file, not replacement bytes").toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(await readFile(file)).toEqual(bytes);
    expect(await reader.readFile()).toEqual(bytes);
    await reader.close();
    reader = undefined;
    await writeFile(file, "corrupt");
    const repaired = await retain();
    expect(repaired.value).toEqual(first.value);
    expect(await readFile(file)).toEqual(bytes);
    expect(await listBlobs()).toEqual(files);

    const conflicting = JSON.stringify(
      takeoffCaptureSchema.parse({
        ...JSON.parse(bytes.toString("utf8")),
        capturedAt: "2020-01-01T00:00:00.000Z",
      }),
    );
    await writeFile(file, conflicting);
    const refused = await answer();
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(refused.body)).toContain("ContentAddressCorruption");
    expect(await readFile(file, "utf8")).toBe(conflicting);
  } finally {
    await reader?.close();
    unregister();
    await f.close();
  }
});
