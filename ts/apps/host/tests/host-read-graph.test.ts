import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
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
import { historyPointSchema } from "@pe/agent-contracts";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { History } from "../src/reads/history.ts";
import { nativeRead } from "@pe/host-internal/reads/evaluator";
import { registeredReads } from "../src/reads/routes.ts";
import { familiesViewArgs } from "@pe/agent-contracts";
import {
  read,
  leaf,
  documentMark,
  RefusedPartition,
  type InputPort,
} from "@pe/host-internal/reads/evaluator";
import { Publications } from "../src/reads/publications.ts";
import { FIRM_SEED } from "@pe/ducts-host/ducts-inputs";
import { BridgeError } from "@pe/host-internal/dispatch";
import { RequestIdentity, admittedRequestIdentity } from "@pe/host-internal/request-identity";
import { CurrentInputConsumption, type ReadSetId } from "@pe/host-internal/input-occurrence";
import { HostInputReadSets } from "../src/input-occurrence.ts";
import { openRecordingWriter, openRecordingReader } from "../src/native-recording.ts";
import { hostNativeReadFor } from "../src/recorded-native-read.ts";
import { type HostInputLane } from "@pe/host-internal/input-recording";
import { settle } from "./effect-test.ts";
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
import { subjectCode, type UniqueId } from "@pe/agent-contracts";
import { contract } from "@pe/agent-contracts/handle";
import { nativeArgs } from "@pe/agent-contracts/native-output-read";
import { CacheReadings } from "@pe/host-internal/sqlite";
import { body } from "@pe/host-internal/read-graph";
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
  const probe = (generation: number, release = false) =>
    f.probe({
      read: "fans.calc",
      subscription: "keyed-read",
      generation,
      release,
      args: { target, fan: [], calcPath: "" },
    });
  try {
    const current = await probe(0);
    expect(current.status, await current.clone().text()).toBe(200);
    expect(await current.json()).toMatchObject({ state: "current" });
    const nativeCalls = f.nativeCalls;
    documents = [row, { ...row, openId: "other-open" }];
    const ambiguous = await probe(1);
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toMatchObject({ problem: "ambiguous" });
    documents = [];
    const closed = await probe(2);
    expect(closed.status).toBe(409);
    expect(await closed.json()).toMatchObject({ problem: "document-closed" });
    expect((await probe(3, true)).status).toBe(200);
    expect(f.nativeCalls).toBe(nativeCalls);
  } finally {
    await f.close();
  }
});

test("S6 a completed read reuses only the same definition, arguments and marked opening", async () => {
  const publications = new Publications();
  const input = z.object({
    target: documentMark.input,
    option: z.number(),
    extra: z.boolean().optional(),
  });
  const extra = leaf("untracked", z.null(), z.number(), false);
  const native = leaf("native", nativeArgs, z.number(), false);
  const operation = "mep.system.members";
  const admitted: (readonly string[])[] = [];
  let reads = 0,
    revision = 0,
    open = true;
  const kept: string[] = [];
  const plans = contract("probe.plans", {
    input,
    data: z.number(),
    uses: [operation],
    load: { freshBy: ["document-mark"] },
  });
  const definition = body(plans, async (ctx, args) => {
    reads++;
    const mark = await ctx.read(documentMark, args.target);
    await ctx.read(native, {
      key: operation,
      request: {},
      target: { kind: "document", key: args.target },
    });
    return mark.generation + (args.extra ? await ctx.read(extra, null) : args.option);
  });
  const run = (option = 2, target = ref, extra = false) => {
    const port: InputPort = {
      evaluation: String(reads),
      origin: {},
      revision: () => revision,
      async take(name) {
        return name === "document-mark"
          ? { observedSince: 0, changedAt: null, generation: revision }
          : 10;
      },
      reuse: {
        target,
        scope: "local",
        ready: async (keys) => {
          admitted.push(keys);
          return true;
        },
        current: () => open,
      },
    };
    return publications.publish(
      "probe",
      0,
      definition,
      { target, option, extra },
      port,
      async (publication) => () => {
        kept.push(publication.value!.inputs);
      },
    );
  };
  const first = await run();
  expect((await run()).value?.evaluation).toBe(first.value?.evaluation);
  expect(admitted).toEqual([[operation]]);
  expect(kept).toEqual([first.value?.inputs, first.value?.inputs]);
  expect(reads).toBe(1);
  revision++;
  expect((await run()).value?.data).toBe(3);
  await run(3);
  await run(2, fixtureDocumentKey("spike/another"));
  open = false;
  await run();
  open = true;
  await run(2, ref, true);
  await run(2, ref, true);
  expect(reads).toBe(7);
});

test("JZ read subscriptions reclaim capacity through release and reject released flights", async () => {
  const hold = gate();
  const definition = read("test.capacity-lifetime", {
    input: z.number(),
    output: z.number(),
    async run(_ctx, value) {
      if (value === -1) {
        hold.entered.resolve();
        await hold.release.promise;
      }
      return value;
    },
  });
  const unregister = registeredReads.register({ capacity: definition });
  const f = await fixture();
  const send = async (subscription: string, generation: number, args: number, release = false) => {
    const response = await f.probe({
      read: definition.name,
      subscription,
      generation,
      args,
      release,
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  };
  let pending: Promise<any> | undefined;
  try {
    // Reuse one slot first so the base exposes the independent 512-key leak.
    for (let i = 0; i < 600; i++) {
      const value = await send("changing-key", i, i);
      expect(value.state, JSON.stringify(value)).toBe("current");
      expect(value.value.data).toBe(i);
      await send("changing-key", i, i, true);
    }
    pending = send("released-flight", 0, -1);
    await hold.entered.promise;
    await send("released-flight", 0, -1, true);
    expect((await send("released-flight", 0, -1)).state).toBe("superseded");
    // Cross the tombstone bound while the old evaluation remains in flight.
    for (let i = 0; i < 160; i++) {
      const id = `churn-${i}`;
      expect((await send(id, 0, i)).state).toBe("current");
      await send(id, 0, i, true);
    }
    const successor = await send("released-flight", 1, 999);
    expect(successor.state).toBe("current");
    hold.release.resolve();
    expect((await pending).state).toBe("superseded");
    // An old flight cannot overwrite the successor's retained publication.
    expect((await send("released-flight", 1, 999)).value.data).toBe(999);
    await send("released-flight", 1, 999, true);
    // Shared ownership survives releasing just one of its subscriptions.
    const shared = await send("shared-left", 0, 1000);
    await send("shared-right", 0, 1000);
    await send("shared-left", 0, 1000, true);
    expect((await send("shared-right", 1, 1000)).version).toBeGreaterThan(shared.version);
    await send("shared-right", 1, 1000, true);
    // The simultaneous slot cap remains a limit, rather than a churn counter.
    for (let i = 0; i < 128; i++) expect((await send(`live-${i}`, 0, i)).state).toBe("current");
    const full = await f.probe({
      read: "work.timeline",
      subscription: "overflow",
      generation: 0,
      args: { works: [] },
    });
    expect(full.status).toBe(429);
    expect(await full.json()).toMatchObject({
      problem: "read.subscription-capacity",
      message: "Read subscription capacity reached",
    });
    await send("live-0", 0, 0, true);
    expect((await send("overflow", 0, 128)).state).toBe("current");
  } finally {
    hold.release.resolve();
    await pending;
    unregister();
    await f.close();
  }
});

test("JZ input-open admissions survive unrelated release churn", async () => {
  const liveOpen = gate(),
    releasedOpen = gate(),
    flight = gate();
  const lateFlight = Promise.withResolvers<void>();
  let starts = 0;
  const definition = read("test.exact-admission", {
    input: z.number(),
    output: z.number(),
    async run(_ctx, value) {
      if (value === -1) {
        flight.entered.resolve();
        if (++starts === 2) lateFlight.resolve();
        await flight.release.promise;
      }
      return value;
    },
  });
  const unregister = registeredReads.register({ exact: definition });
  const f = await fixture();
  const send = async (subscription: string, args = 0, release = false) => {
    const response = await f.probe({
      read: definition.name,
      subscription,
      generation: 0,
      args,
      release,
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const pending: Promise<any>[] = [];
  let restore = () => {};
  try {
    await send("initialize");
    const sets = Context.get(f.reads.services, HostInputReadSets);
    const open = sets.open;
    const spy = vi.spyOn(sets, "open");
    restore = () => spy.mockRestore();
    const holdOpen = (hold: ReturnType<typeof gate>) =>
      spy.mockImplementationOnce((...args) =>
        Effect.gen(function* () {
          hold.entered.resolve();
          yield* Effect.promise(() => hold.release.promise);
          return yield* open(...args);
        }),
      );
    holdOpen(liveOpen);
    pending.push(send("live-opening"));
    await liveOpen.entered.promise;
    holdOpen(releasedOpen);
    pending.push(send("released-opening"));
    await releasedOpen.entered.promise;
    await send("released-opening", 0, true);
    // Neither request has acquired a publication slot yet.
    for (let i = 0; i < 160; i++) await send(`other-release-${i}`, 0, true);
    liveOpen.release.resolve();
    releasedOpen.release.resolve();
    const [live, released] = await Promise.all(pending);
    expect(live.state, JSON.stringify(live)).toBe("current");
    expect(released.state).toBe("superseded");
    // Releasing the last slot must not discard its still-running key owner.
    pending.push(send("flight-left", -1));
    await flight.entered.promise;
    await send("flight-left", -1, true);
    pending.push(send("flight-right", -1));
    // Both input sets are independent, but their key's version lineage is shared.
    await lateFlight.promise;
    flight.release.resolve();
    expect((await pending[2]).state).toBe("superseded");
    expect((await pending[3]).state).toBe("current");
    expect((await pending[3]).version).toBe(2);
  } finally {
    liveOpen.release.resolve();
    releasedOpen.release.resolve();
    flight.release.resolve();
    await Promise.allSettled(pending);
    restore();
    unregister();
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
      const response = await f.probe({
        read: definition.name,
        subscription: "document-handle",
        generation: 1,
        args: { target },
      });
      const body = (await response.json()) as {
        state: string;
        value: { trace: { name: string; args: unknown }[] };
      };
      expect(response.status).toBe(200);
      expect(body.state).toBe("current");
      expect(body.value.trace).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "native",
            args: expect.objectContaining({ target: { kind: "document", key: ref } }),
          }),
          expect.objectContaining({ name: "document-mark", args: ref }),
        ]),
      );
    }
    const calls = f.nativeCalls;
    const denied = await f.probe({
      read: definition.name,
      subscription: "wrong-target",
      generation: 1,
      args: { target: { kind: "host" } },
    });
    expect(denied.status).not.toBe(200);
    expect(f.nativeCalls).toBe(calls);
    for (const target of [
      { kind: "session", session: "spike" },
      { kind: "document", key: { session: "spike" } },
    ]) {
      const refused = await f.probe({
        read: definition.name,
        subscription: "invalid-target",
        generation: 1,
        args: { target },
      });
      expect(refused.status).not.toBe(200);
      expect(f.nativeCalls).toBe(calls);
    }
    expect(() => nativeRead("ducts.apply")).toThrow("Read/Read");
  } finally {
    unregister();
    await f.close();
  }
});

test("History keeps its own recorded references after HTTP-only slots are reclaimed", async () => {
  const f = await fixture(true);
  const publish = async (subscription: string, fan: string[] = []) => {
    const response = await f.request(
      new Request("http://host/pe/reads/value", {
        method: "POST",
        body: JSON.stringify({
          read: "fans.calc",
          args: { target: ref, fan, calcPath: "" },
          subscription,
          generation: 0,
        }),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  try {
    const first = await publish("request-only");
    expect(f.reads.publications.history()).toEqual({});
    const point = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    const fan = first.value.data.fans.rows.find((row: { mark: string }) => row.mark === "MUAS-1");
    const next = await publish("next-request", [fanCode(fan)]);
    expect(f.reads.publications.history()).toEqual({});
    expect(next.value.evaluation).not.toBe(first.value.evaluation);
    const later = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    expect(later.history.publications).toHaveLength(1);
    expect(later.history.publications[0]!.evaluation).toBe(next.value.evaluation);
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

test("History reopens the host's exact publication after newer Values, with no live fill", async () => {
  const f = await fixture(true);
  try {
    const first = await f.send(0, []);
    expect(first.state, first.reason).toBe("current");
    const listed = await f.history(`?document=${encodeURIComponent(path)}`);
    expect(listed.points, listed.problem).toHaveLength(1);
    expect(
      (await f.history(`?document=${encodeURIComponent(path.toUpperCase())}`)).points,
    ).toHaveLength(0);
    const point = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    const fan = first.value!.data.fans.rows.find((row) => row.mark === "MUAS-1")!;
    const next = await f.send(1, [fanCode(fan)]);
    expect(next.state, next.reason).toBe("current");
    expect(next.value!.evaluation).not.toBe(first.value!.evaluation);
    const calls = f.nativeCalls;
    const opened = await f.send(2, [], undefined, "new-browser", false, point.id);
    expect(opened).toEqual({ ...first, generation: 2 });
    expect(f.nativeCalls).toBe(calls);
    const stored = await f.history(`?at=${point.id}`);
    expect(stored.work.length).toBeGreaterThan(0);
    const reader = await settle(openRecordingReader(join(f.dir, "recording"), identity, bounds));
    const cold = new History(reader, settle);
    expect(await cold.publication(point.id, "fans.calc", "fans.calc")).toEqual(first);
    await expect(cold.publication(point.id, "never-published", "fans.calc")).rejects.toThrow(
      "never published",
    );
    await expect(cold.publication(point.id, "fans.calc", "fans.calc", next.key)).rejects.toThrow(
      "never published",
    );
    expect(() => cold.capture(fixtureDocumentKey(path))).toThrow();
    f.changed();
    const stale = historyPointSchema.parse(
      await f.history("", { kind: "captured", document: path }),
    );
    expect(stale.history.publications[0]!.state).toBe("refresh-needed");
    expect((await cold.publication(point.id, "fans.calc", "fans.calc")) as object).toEqual(first);
    const publications = new Publications();
    publications.observe("slot", () => {});
    let revision = 0,
      committed = false;
    const input = leaf("input", z.null(), z.number());
    const definition = read("persist-fence", {
      input: z.null(),
      output: z.number(),
      run: (ctx) => ctx.read(input, null),
    });
    const port = {
      evaluation: "inputs",
      origin: {},
      take: async () => 1,
      revision: () => revision,
    };
    const initial = await publications.publish("slot", 0, definition, null, port);
    const invalidated = await publications.publish("slot", 1, definition, null, port, async () => {
      revision++;
      return () => {
        committed = true;
      };
    });
    expect(invalidated).toMatchObject({
      state: "refresh-needed",
      version: initial.version,
      value: { evaluation: initial.value!.evaluation },
    });
    expect(committed).toBe(false);
  } finally {
    await f.close();
  }
}, 60_000);

test("F1 MUAS-1 -> FC-23 -> MUAS-1 never publishes an old generation, including equal args", async () => {
  const f = await fixture();
  const a = gate(),
    b = gate();
  try {
    const initial = await f.send(0, []);
    expect(initial.state, initial.reason).toBe("current");
    const rows = initial.value!.data.fans.rows;
    const fan = (mark: string) => {
      const row = rows.find((row) => row.mark === mark);
      expect(row).toBeDefined();
      return fanCode(row!);
    };
    const first = f.send(1, [fan("MUAS-1")], a);
    await a.entered.promise;
    const middle = f.send(2, [fan("FC-23")], b);
    await b.entered.promise;
    const current = await f.send(3, [fan("MUAS-1")]);
    expect(current.state, current.reason).toBe("current");
    expect(current.value!.data.open!.overview.fan!.mark).toBe("MUAS-1");
    b.release.resolve();
    expect((await middle).state).toBe("superseded");
    a.release.resolve();
    expect((await first).state).toBe("superseded");
    expect((await f.send(4, [fan("MUAS-1")])).version).toBeGreaterThan(current.version);
    await f.send(1, [fan("MUAS-1")], undefined, "released-before-admission", true);
    expect((await f.send(1, [fan("MUAS-1")], undefined, "released-before-admission")).state).toBe(
      "superseded",
    );
    // Equal recipe and generation cannot make another subscription consume this one's input set.
    const other = gate();
    const held = f.send(1, [fan("MUAS-1")], other, "left");
    await other.entered.promise;
    try {
      const independent = await f.send(1, [fan("MUAS-1")], undefined, "right");
      expect(independent.state, independent.reason).toBe("current");
      other.release.resolve();
      const own = await held;
      expect(own.value!.inputs).not.toBe(independent.value!.inputs);
    } finally {
      other.release.resolve();
      await held;
    }
  } finally {
    a.release.resolve();
    b.release.resolve();
    await f.close();
  }
});

test("F2 Work, same-version firm criteria and document mark changes during a multi-read Fans evaluation retain the labelled old Value", async () => {
  for (const cause of ["work", "firm", "mark", "same-ms-mark", "all"]) {
    const f = await fixture();
    let hold: ReturnType<typeof gate> | undefined;
    try {
      const roster = await f.send(0, []);
      const row = roster.value!.data.fans.rows.find((row) => row.mark === "MUAS-1")!;
      const selected = [fanCode(row)];
      const before = await f.send(1, selected);
      expect(before.state, before.reason).toBe("current");
      hold = f.holdNative();
      const pending = f.send(2, selected);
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
      const result = await pending;
      if (cause === "work" || cause === "all") {
        // Start-capture supersedes the pending request, not the retained publication.
        expect(result.state, `${cause}: ${result.reason}`).toBe("superseded");
        expect(result.value).toBeNull();
      } else {
        expect(result.state, `${cause}: ${result.reason}`).toBe("refresh-needed");
        expect(result.value!.evaluation).toBe(before.value!.evaluation);
        expect(result.value!.freshness).toBe("refresh-needed");
        expect(result.version).toBe(before.version);
      }
      // The surface still holds the old Value and receives its exact version with a stale label.
      expect(await f.publicationEvent(2)).toEqual({
        generation: 2,
        version: before.version,
        state: "refresh-needed",
        ...(["mark", "same-ms-mark", "all"].includes(cause) && {
          refreshCause: "document-changed",
        }),
      });
    } finally {
      hold?.release.resolve();
      await f.close();
    }
  }
}, 60_000);

test("F3 three native batches retain the middle refusal on offline replay; no live bridge is constructed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "host-read-refused-"));
  const writer = await settle(
    openRecordingWriter(stateFixture(join(dir, "recording")), identity, bounds),
  );
  let liveCalls = 0,
    poison = 0;
  const batch = leaf("native-batch", z.array(z.number()), z.array(z.number()), false);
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
    const publications = new Publications();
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
                const result = yield* Effect.promise(() =>
                  publications.publish("probe", 0, definition, null, {
                    evaluation: root.id,
                    origin: lane.kind,
                    revision: () => 0,
                    take: async (_name, ids) => {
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
    expect(before.state, before.reason).toBe("current");
    expect(before.value.evaluation).not.toBe(before.value.inputs);
    expect(before.value.coverage).toEqual({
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
    const after = await send(replay, before.value.inputs);
    expect(after.state, after.reason).toBe("current");
    expect(after.value.evaluation).toBe(before.value.evaluation);
    expect(after.value.data).toEqual(before.value.data);
    expect(after.value.coverage).toEqual(before.value.coverage);
    expect(after.value.trace).toEqual(before.value.trace);
    expect(poison).toBe(0);
    expect(liveCalls).toBe(3);
  } finally {
    await live?.dispose();
    await replay?.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTP retention reuses an open capture, quarantines and rebuilds rejected or conflicting bytes, and refuses corrupt verified reads", async () => {
  const retained = leaf("file:takeoff-capture", takeoffSnapshotInput, takeoffCaptureSchema, false);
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
  const retain = async (generation: number) => {
    const response = await f.probe({
      read: definition.name,
      subscription: `retain-${generation}`,
      generation,
      args,
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  };
  try {
    const raced = await Promise.all([retain(0), retain(1)]);
    const first = raced[0];
    expect(raced[1].state, JSON.stringify(raced[1])).toBe("current");
    expect(raced[1].value.data).toEqual(first.value.data);
    expect(first.state, JSON.stringify(first)).toBe("current");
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
    const second = await retain(2);
    expect(second.state, JSON.stringify(second)).toBe("current");
    expect(second.value.data).toEqual(first.value.data);
    const after = await stat(file, { bigint: true });
    expect(after.ino, "same file, not replacement bytes").toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(await readFile(file)).toEqual(bytes);
    expect(await reader.readFile()).toEqual(bytes);
    await reader.close();
    reader = undefined;
    await writeFile(file, "corrupt");
    const repaired = await retain(3);
    expect(repaired.state, JSON.stringify(repaired)).toBe("current");
    expect(repaired.value.data).toEqual(first.value.data);
    expect(await readFile(file)).toEqual(bytes);
    expect(await listBlobs()).toEqual(files);

    const conflicting = JSON.stringify(
      takeoffCaptureSchema.parse({
        ...JSON.parse(bytes.toString("utf8")),
        capturedAt: "2020-01-01T00:00:00.000Z",
      }),
    );
    await writeFile(file, conflicting);
    // Invariant 7: verified read refuses mismatched bytes with ContentAddressCorruption, while
    // re-putting quarantines the mismatched bytes verbatim and restores verified bytes at the address.
    const savedId = JSON.parse(bytes.toString("utf8")).id as string;
    const verifier = new CacheReadings(
      stateFixture(join(f.dir, "captures")),
      join(f.dir, "aps"),
      () => new Date().toISOString(),
    );
    try {
      const keptTakeoff = verifier.kept.of("takeoff", takeoffCaptureSchema);
      await expect(keptTakeoff.saved(savedId)).rejects.toMatchObject({
        code: "ContentAddressCorruption",
      });
    } finally {
      await verifier.close();
    }
    const quarantinedHeal = await retain(4);
    expect(quarantinedHeal.state, JSON.stringify(quarantinedHeal)).toBe("current");
    expect(quarantinedHeal.value.data).toEqual(first.value.data);
    expect(await readFile(file)).toEqual(bytes);
    const quarantineDir = join(f.dir, "captures", "quarantine");
    const quarantinedEntries = await readdir(quarantineDir);
    const quarantinedTexts = await Promise.all(
      quarantinedEntries.map((name) => readFile(join(quarantineDir, name), "utf8")),
    );
    expect(quarantinedTexts).toContain(conflicting);
  } finally {
    await reader?.close();
    unregister();
    await f.close();
  }
});
