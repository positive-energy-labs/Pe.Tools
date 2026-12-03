import {
  readCredential,
  reveal as revealCredential,
  type Secret,
} from "@pe/host-contracts/credential-read";
import { LaneId } from "@pe/agent-contracts/pea-session";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Fiber, Layer, Schema } from "effect";
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { NodeHttpServer } from "@effect/platform-node";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { RequestIdentity } from "@pe/host-internal/request-identity";
import { command } from "@pe/host-internal/command-executor";
import { T3_CONTEXT_PATH, T3_CONTEXT_SECRET_HEADER } from "@pe/runtime/context";
import { expect } from "vite-plus/test";
import { z } from "zod";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { SessionView } from "@pe/agent-contracts/pea-session";
import { threadExportSchema } from "@pe/agent-contracts";
import { bindControl, callerOf, exchangeT3Context, originOf } from "../src/control.ts";
import {
  attachRunBinding,
  type RunBindingEvent,
  type RunBindingFeed,
} from "../src/engine/run-binding.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { requestIdentityLayer } from "../src/request-identity.ts";
import { RunRegistry } from "../src/run-registry.ts";
import { captureLogs, effectTest } from "./effect-test.ts";
import { journalFixture } from "./storage.ts";
import { createReceiptExport } from "../src/receipt-export.ts";
import { releaseCredential } from "@pe/host-contracts/credential-read";
import { exportThread } from "../src/thread-export.ts";

const root = { thread: "T", turn: "R" };
const later = { thread: "T", turn: "next" };
const child = { thread: "child", turn: "child-run" };
const grandchild = { thread: "grandchild", turn: "grandchild-run" };
const secret = readCredential("fixture:t3-run-binding.test:0", () => "fixture-exchange-credential");
const running = (ref: typeof root): Extract<RunBindingEvent, { kind: "run" }> => ({
  kind: "run",
  ref,
  phase: "running",
  codex: { thread: `native-${ref.thread}`, turn: `native-${ref.turn}` },
});
const lineage = (thread: string, parent: typeof root | null): RunBindingEvent => ({
  kind: "thread-lineage",
  thread,
  parent,
});
const codex = (ref: typeof root) =>
  ({ kind: "codex", thread: `native-${ref.thread}`, turn: `native-${ref.turn}` }) as const;
const fakeFeed = (...snapshot: RunBindingEvent[]) => {
  const listeners = new Set<(event: RunBindingEvent) => void>();
  const feed: RunBindingFeed = {
    subscribe(listener) {
      listeners.add(listener);
      snapshot.forEach(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    feed,
    publish: (event: RunBindingEvent) => listeners.forEach((listener) => listener(event)),
  };
};

effectTest("Claude startup notices validate thread ids before logging", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const fake = "sk-fake-startup-thread-marker";
    const thread = "5f5a40b0-98ea-4f8a-a915-7c041f00c467";
    const source = fakeFeed(
      { kind: "claude-session", thread: fake },
      { kind: "claude-session", thread },
    );
    yield* attachRunBinding(source.feed, secret);
    yield* TestClock.adjust("15 seconds");
    const warning = JSON.stringify(logs.lines);
    expect(warning.includes(fake)).toBe(false);
    expect(warning).toContain("claude-startup-timeout");
    expect(warning).toContain(thread);
  }).pipe(Effect.provide(RunRegistry.layer), Effect.provide(logs.layer));
});

effectTest("Claude startup proves connection for its own thread or records one notice", () =>
  Effect.gen(function* () {
    const source = fakeFeed();
    const notices: string[] = [];
    yield* attachRunBinding(source.feed, secret, (thread) =>
      Effect.sync(() => {
        notices.push(thread);
      }),
    );
    yield* exchangeT3Context(revealCredential(secret), {
      kind: "claude-startup",
      thread: "connected",
    });
    source.publish({ kind: "claude-session", thread: "connected" });
    source.publish({ kind: "claude-session", thread: "missing" });
    expect(
      (yield* Effect.result(
        exchangeT3Context("bad-secret", {
          kind: "claude-startup",
          thread: "missing",
        }),
      ))._tag,
    ).toBe("Failure");
    yield* TestClock.adjust("14 seconds");
    expect(notices).toEqual([]);
    yield* TestClock.adjust("1 second");
    source.publish({ kind: "claude-session", thread: "missing" });
    yield* TestClock.adjust("15 seconds");
    expect(notices).toEqual(["missing"]);
  }).pipe(Effect.provide(RunRegistry.layer)),
);

effectTest("Codex's exact T3 run and delegated root reach the receipt through host admission", () =>
  Effect.gen(function* () {
    const runs = yield* RunRegistry;
    yield* Effect.acquireRelease(
      Effect.sync(() => bindControl({ runs })),
      () => Effect.sync(() => bindControl({ runs: undefined })),
    );
    const source = fakeFeed(
      lineage("T", null),
      lineage("child", root),
      running(root),
      running(child),
    );
    yield* attachRunBinding(source.feed, secret);
    const dir = mkdtempSync(join(tmpdir(), "pe-t3-receipts-"));
    const journalServices = yield* Layer.build(
      ActionJournalService.at(
        journalFixture(join(dir, "journal.json")),
        Date.now,
        undefined,
        undefined,
        FetchHttpClient.layer,
      ),
    );
    const journal = Context.get(journalServices, ActionJournalService);
    const telemetry = createReceiptExport({
      journal,
      root: stateFixture(dir),
      stamps: { host: null, web: null },
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => telemetry.close()));
    journal.bindCommands({
      probe: async () => null,
      resolve: () =>
        command(
          {
            says: "Record caller",
            needs: "nothing",
            effect: "command",
            dirties: [],
            input: z.object({}),
          },
          z.null(),
          { bind: async () => ({ effects: [] }), run: () => Effect.succeed(null) },
        ),
    });
    const server = createServer();
    const port = () => (server.address() as import("node:net").AddressInfo).port;
    const identity = requestIdentityLayer({
      port,
      telemetry,
      frontendOrigin: Effect.succeed(undefined),
      share: {
        read: async () => {
          throw Error("Loopback only");
        },
        observe: () => {},
      },
    });
    const routes = HttpRouter.add("POST", "/probe", () =>
      Effect.gen(function* () {
        const admitted = yield* RequestIdentity;
        const receipt = yield* Effect.tryPromise(async () => {
          await journal.invoke(
            { id: admitted.requestId, key: "probe", target: { kind: "host" }, input: {} },
            { caller: admitted.caller, basis: null },
          );
          return journal.wait(admitted.requestId);
        }).pipe(Effect.orDie);
        return HttpServerResponse.jsonUnsafe({ receipt, origin: originOf(receipt.caller) });
      }),
    );
    yield* Layer.build(
      HttpRouter.serve(routes.pipe(Layer.provide(identity))).pipe(
        Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
      ),
    );

    yield* Effect.tryPromise(async () => {
      const base = `http://127.0.0.1:${port()}`;
      const exchange = (ref: typeof root, credential = secret, headers?: Record<string, string>) =>
        fetch(`${base}${T3_CONTEXT_PATH}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [T3_CONTEXT_SECRET_HEADER]: revealCredential(credential),
            ...headers,
          },
          body: JSON.stringify({ ...codex(ref), toolName: "pe_find" }),
        });
      const probe = (context: string) =>
        fetch(`${base}/probe`, { method: "POST", headers: { [HOST_CONTEXT_HEADER]: context } });
      const parent = (await (await exchange(root)).json()) as { context: string };
      const delegate = (await (await exchange(child)).json()) as { context: string };
      expect(await (await probe(parent.context)).json()).toMatchObject({
        receipt: { state: "succeeded", caller: { run: root } },
        origin: { run: root, root },
      });
      source.publish(running(later));
      source.publish({ kind: "run", ref: root, phase: "completed" });
      expect(await (await probe(delegate.context)).json()).toMatchObject({
        receipt: { state: "succeeded" },
        origin: { run: child, root },
      });
      expect(await (await exchange(root)).json()).toMatchObject({
        refusal: { code: "run.closed" },
      });
      expect((await probe(parent.context)).headers.get("x-pe-refusal")).toBe("run.closed");
      expect(
        (
          await exchange(
            later,
            readCredential("fixture:t3-run-binding.test:1", () => "bad"),
          )
        ).status,
      ).toBe(403);
      expect((await exchange(later, secret, { origin: base })).status).toBe(403);
      expect((await exchange(later)).status).toBe(200);
      await telemetry.close();
      const session = Schema.decodeUnknownSync(SessionView)({
        ref: root.thread,
        title: "Fixture",
        environment: "fixture-env",
        lineage: { root: root.thread },
        model: {
          lane: { kind: "legacy", id: LaneId.make("codex"), engine: "codex" },
          model: "fixture",
        },
        delivery: { busy: true, run: later },
        items: [],
        children: [],
        background: [],
        queued: [],
        runs: [
          { ref: root, ordinal: 1, phase: "completed" },
          { ref: later, ordinal: 2, phase: "running" },
        ],
      });
      const threadId = await journal.opaqueId("thread", root.thread);
      const unbound = await journal.recordFact(
        { kind: "turn", phase: "started" },
        { requestId: crypto.randomUUID(), threadId },
      );
      readCredential("fixture:download", () => "V4q9mT2sx");
      const exported = await exportThread({ ...session, title: "echo V4q9mT2sx" }, journal).finally(
        () => releaseCredential("fixture:download"),
      );
      expect(await exported.clone().text()).not.toContain("V4q9mT2sx");
      expect(exported.headers.get("content-disposition")).toMatch(
        /^attachment; filename="session-/,
      );
      const archive = threadExportSchema.parse(await exported.json());
      expect(
        archive.runs.map(({ ref, receipts }) => [
          ref,
          receipts.map(({ body }) => body.kind).sort(),
        ]),
      ).toEqual([
        [root, ["action", "mcp"]],
        [later, ["mcp"]],
      ]);
      expect(archive.unboundReceipts.map(({ id }) => id)).toEqual([unbound.id]);
    });
  }).pipe(Effect.provide(RunRegistry.layer)),
);

effectTest("a native Codex child retains its spawning run's Stop fence across parent turns", () =>
  Effect.gen(function* () {
    const native = codex(child);
    const source = fakeFeed(
      lineage(root.thread, null),
      { ...running(root), providerTurnId: "provider-turn" },
      {
        kind: "codex-native-child",
        thread: child.thread,
        parentTurn: "provider-turn",
        codex: native,
      },
    );
    const binding = yield* attachRunBinding(source.feed, secret);
    const exchange = () => exchangeT3Context(revealCredential(secret), native);
    const { context } = yield* exchange();
    expect(
      callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: revealCredential(context) }),
    ).toMatchObject({
      caller: { run: root, root },
    });
    binding.closePeRunAuthority(root);
    source.publish(running(later));
    expect(yield* Effect.result(exchange())).toMatchObject({
      _tag: "Failure",
      failure: { code: "run.closed" },
    });
    const missing = yield* exchangeT3Context(revealCredential(secret), {
      ...native,
      turn: "unlinked",
    }).pipe(Effect.result, Effect.forkScoped);
    yield* TestClock.adjust("3 seconds");
    expect(yield* Fiber.join(missing)).toMatchObject({
      _tag: "Failure",
      failure: { code: "run.none", detail: expect.stringContaining("parent-run link") },
    });
  }).pipe(Effect.provide(RunRegistry.layer)),
);

effectTest("shell calls bind the second run and refuse overlapping or settled runs", () =>
  Effect.gen(function* () {
    const source = fakeFeed(lineage(root.thread, null), running(root));
    const binding = yield* attachRunBinding(source.feed, secret);
    const shell = () =>
      exchangeT3Context(revealCredential(secret), { kind: "shell", thread: root.thread });
    const { context } = yield* shell();
    expect(
      callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: revealCredential(context) }),
    ).toMatchObject({
      caller: { run: root },
    });
    binding.closePeRunAuthority(root);
    expect(yield* Effect.result(shell())).toMatchObject({
      _tag: "Failure",
      failure: { code: "run.closed" },
    });
    source.publish(running(later));
    expect(yield* Effect.result(shell())).toMatchObject({
      _tag: "Failure",
      failure: { code: "run.none" },
    });
    source.publish({ kind: "run", ref: root, phase: "interrupted" });
    const second = yield* shell();
    expect(
      callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: revealCredential(second.context) }),
    ).toMatchObject({
      caller: { run: later },
    });
    source.publish({ kind: "run", ref: later, phase: "completed" });
    expect(yield* Effect.result(shell())).toMatchObject({
      _tag: "Failure",
      failure: { code: "run.none" },
    });
  }).pipe(Effect.provide(RunRegistry.layer)),
);

effectTest("the feed closes exact runs, preserves ancestry, and tombstones deleted threads", () =>
  Effect.gen(function* () {
    const runs = yield* RunRegistry;
    const source = fakeFeed(
      lineage("T", null),
      lineage("child", root),
      lineage("grandchild", child),
      running(root),
      running(child),
      running(grandchild),
    );
    const binding = yield* attachRunBinding(source.feed, secret);
    const exchange = (ref: typeof root) => exchangeT3Context(revealCredential(secret), codex(ref));
    const refusal = { _tag: "Failure", failure: { code: "run.closed" } };
    const context = (ref: typeof root) =>
      Effect.gen(function* () {
        const result = yield* exchange(ref);
        const admitted = callerOf(
          { kind: "local" },
          { [HOST_CONTEXT_HEADER]: revealCredential(result.context) },
        );
        if (!("caller" in admitted)) return yield* Effect.die(admitted.refusal);
        return originOf(admitted.caller);
      });
    const parent = yield* context(root);
    const childOrigin = yield* context(child);
    source.publish({ kind: "run", ref: root, phase: "failed" });
    expect(() => runs.checkpoint(parent)).toThrow(/run.stopped/);
    expect(() => runs.checkpoint(childOrigin)).not.toThrow();
    expect(yield* context(grandchild)).toMatchObject({ run: grandchild, root });

    source.publish({ kind: "run", ref: child, phase: "completed" });
    expect(() => runs.checkpoint(childOrigin)).not.toThrow();
    source.publish({ kind: "thread-deleted", thread: child.thread });
    expect(() => runs.checkpoint(childOrigin)).toThrow(/run.stopped/);
    expect(yield* Effect.result(exchange(child))).toMatchObject(refusal);
    source.publish(running(child));
    expect(yield* Effect.result(exchange(child))).toMatchObject(refusal);

    binding.closePeRunAuthority(grandchild);
    expect(yield* Effect.result(exchange(grandchild))).toMatchObject(refusal);
    binding.closePeRunAuthority(later); // A cancel may win before the feed publishes the run.
    source.publish(running(later));
    expect(yield* Effect.result(exchange(later))).toMatchObject(refusal);
  }).pipe(Effect.provide(RunRegistry.layer)),
);

effectTest("an explicit ancestor Stop fences existing calls and children admitted afterwards", () =>
  Effect.gen(function* () {
    const source = fakeFeed(
      lineage(root.thread, null),
      lineage(child.thread, root),
      running(root),
      running(child),
    );
    const binding = yield* attachRunBinding(source.feed, secret);
    const { context } = yield* exchangeT3Context(revealCredential(secret), codex(child));
    const caller = () =>
      callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: revealCredential(context) });
    expect(caller()).toHaveProperty("caller");
    binding.closePeRunAuthority(root);
    source.publish(lineage(grandchild.thread, child));
    source.publish(running(grandchild));
    const late = yield* Effect.result(
      exchangeT3Context(revealCredential(secret), codex(grandchild)),
    );
    expect({ late, existing: caller() }).toMatchObject({
      late: { _tag: "Failure", failure: { code: "run.closed" } },
      existing: { refusal: { code: "run.closed" } },
    });
  }).pipe(Effect.provide(RunRegistry.layer)),
);

for (const phase of ["interrupted", "cancelled"] as const) {
  effectTest(`terminal phase ${phase} stops checkpoints and closes later calls`, () =>
    Effect.gen(function* () {
      const runs = yield* RunRegistry;
      const source = fakeFeed(lineage(root.thread, null), running(root));
      yield* attachRunBinding(source.feed, secret);
      const result = yield* exchangeT3Context(revealCredential(secret), codex(root));
      const identity = callerOf(
        { kind: "local" },
        { [HOST_CONTEXT_HEADER]: revealCredential(result.context) },
      );
      if (!("caller" in identity)) return yield* Effect.die(identity.refusal);
      const startup = yield* exchangeT3Context(revealCredential(secret), {
        kind: "claude-startup",
        thread: root.thread,
      });
      source.publish({
        kind: "claude-tool",
        processThread: root.thread,
        toolUse: "original-tool",
        ref: root,
      });
      expect(
        yield* Effect.result(
          exchangeT3Context(revealCredential(startup.context), {
            kind: "claude",
            thread: child.thread,
            toolUse: "original-tool",
          }),
        ),
      ).toMatchObject({ _tag: "Failure", failure: { code: "context.unknown" } });
      expect(
        yield* exchangeT3Context(revealCredential(startup.context), {
          kind: "claude",
          thread: root.thread,
          toolUse: "original-tool",
        }),
      ).toEqual(result);
      source.publish({ kind: "run", ref: root, phase });
      expect(() => runs.checkpoint(originOf(identity.caller))).toThrow(/run.stopped/);
      expect(
        yield* Effect.result(
          exchangeT3Context(revealCredential(startup.context), {
            kind: "claude",
            thread: root.thread,
            toolUse: "original-tool",
          }),
        ),
      ).toMatchObject({ _tag: "Failure", failure: { code: "run.closed" } });
    }).pipe(Effect.provide(RunRegistry.layer)),
  );
}

effectTest(
  "a delayed Claude tool waits for its own projected ID and cannot cross into the next run",
  () =>
    Effect.gen(function* () {
      const source = fakeFeed(lineage(root.thread, null), running(root), running(later));
      yield* attachRunBinding(source.feed, secret);
      source.publish({ kind: "run", ref: root, phase: "completed" });
      const { context } = yield* exchangeT3Context(revealCredential(secret), {
        kind: "claude-startup",
        thread: root.thread,
      });
      const exchange = (toolUse: string) =>
        exchangeT3Context(revealCredential(context), {
          kind: "claude",
          thread: root.thread,
          toolUse,
        });
      const delayed = yield* Effect.forkChild(Effect.result(exchange("old-tool")));
      yield* Effect.yieldNow;
      expect(delayed.pollUnsafe()).toBeUndefined();
      source.publish({
        kind: "claude-tool",
        processThread: root.thread,
        toolUse: "old-tool",
        ref: root,
      });
      expect(yield* Fiber.join(delayed)).toMatchObject({
        _tag: "Failure",
        failure: { code: "run.closed" },
      });

      source.publish({
        kind: "claude-tool",
        processThread: root.thread,
        toolUse: "new-tool",
        ref: later,
      });
      const next = yield* exchange("new-tool");
      expect(
        callerOf({ kind: "local" }, { [HOST_CONTEXT_HEADER]: revealCredential(next.context) }),
      ).toMatchObject({
        caller: { run: later, root: later },
      });
      const missing = yield* Effect.forkChild(Effect.result(exchange("missing-tool")));
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(missing)).toMatchObject({
        _tag: "Failure",
        failure: { code: "run.none" },
      });
    }).pipe(Effect.provide(RunRegistry.layer)),
);
