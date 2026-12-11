import { crossingOf, ownedSession } from "./callers.ts";
import {
  bindFile,
  bindWork,
  isFileWorkRoute,
  podMemberFile,
  writePreviewSchema,
  type Command,
  type ActionReceipt,
} from "@pe/host-contracts/agent";
import { commands, tools } from "@pe/mcps/product-actions";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import type { ActionExecution } from "@pe/host-internal/action-execution";
import { bindingStep, type CommandContext } from "@pe/host-internal/command-executor";
import { assertSealed } from "../src/document-marks.ts";
import { workWriteBoundary } from "../src/work-write-boundary.ts";
import { settle, testDocumentMarks, testJournal } from "./effect-test.ts";
// These fakes read no attempt service; the journal provides them in production.
const runOwned = (run: Effect.Effect<unknown, unknown, unknown>) =>
  settle(run as Effect.Effect<unknown, unknown>);
import { detachedBridge, sessionView } from "./effect-test.ts";
import { sdkSessions } from "./native-receipt-fixture.ts";
import { installFakeSdkCli } from "./sdk-cli-fixture.ts";

let releaseFakeSdk: (() => void) | undefined;
beforeAll(async () => {
  releaseFakeSdk = await installFakeSdkCli(sdkSessions);
});
afterAll(() => {
  releaseFakeSdk?.();
});
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";

const writes = Object.entries(commands).filter(([, definition]) => "writeBoundary" in definition);
const ref = fixtureDocumentKey("boundary-document");
const documentKey = ref;
test.each(writes)("%s accepts only revisioned Work, never a preview flag", (key, definition) => {
  const command: Command = definition;
  if (!command.work) throw Error(`${key} has no Work route`);
  const work = {
    key: isFileWorkRoute(command.work.route)
      ? bindFile(podMemberFile({ pod: "boundary", path: "Schedules/doors.json" }))
      : bindWork(command.work.route, documentKey),
    revision: 1,
  };
  expect(definition.input.safeParse({ work }).success).toBe(true);
  for (const input of [
    {},
    { work, previewOnly: true },
    { work, nativePreview: true },
    { source: {} },
    { work, regions: [] },
    { work, table: {} },
    { work, profile: {} },
  ])
    expect(definition.input.safeParse(input).success).toBe(false);
});

async function fixture() {
  const listeners: ((event: never) => void)[] = [];
  const work = {
    key: bindWork("families", documentKey),
    revision: 1,
  };
  const makeBridge = () =>
    detachedBridge({
      subscribe: (listener: (event: never) => void) => {
        listeners.push(listener);
        return () => {};
      },
      list: Effect.succeed([
        sessionView({
          sessionId: "A",
          connected: true,
          ...ownedSession,
          processId: 42,
          processStartUtcUnixMs: 1000,
          state: {
            openDocuments: [
              { openId: "open-A", key: ref, isFamilyDocument: false, projectHome: null },
            ],
          },
        }),
      ]),
    } as never);
  let bridge = makeBridge();
  let marks = testDocumentMarks(bridge);
  const receipts: ActionReceipt[] = [];
  let request = "one";
  let evidence: unknown = { model: 1 };
  const run = vi.fn(() => Effect.succeed({ applied: true }));
  const make = (definition: Command) => () =>
    workWriteBoundary(
      {
        definition,
        prepared: z.object({ request: z.string(), dependencies: z.unknown() }),
        bind: async (ctx) => {
          expect(ctx.admission.input.source).toEqual({
            pod: "p",
            path: "s.json",
            sha256: "a".repeat(64),
          });
          return {
            effects: [{ kind: "document", key: ref }],
            prepare: async () => ({ request, dependencies: evidence }),
          };
        },
        seal: (raw) => {
          const p = z.object({ request: z.string(), dependencies: z.unknown() }).parse(raw);
          return { request: { request: p.request }, evidence: p.dependencies };
        },
        run,
      },
      bridge,
      { marks },
    );
  const executors = {
    preview: make(commands["families.apply.preview"]),
    apply: make(commands["families.apply"]),
  };
  let current = executors.preview;
  let executor = current();
  const doc = tools.families.work.schema.parse({
    writeIntent: {
      "families.apply": {
        edit: {
          by: "human",
          value: { source: { pod: "p", path: "s.json", sha256: "a".repeat(64) } },
        },
      },
    },
  });
  const ctx: CommandContext = {
    admission: {
      id: "preview",
      key: "families.apply",
      target: { kind: "document", key: documentKey, fence: fixtureFence({ openId: "open-A" }) },
      input: { work },
    },
    caller: { kind: "human", via: "local" },
    act: () => ({ key: documentKey, fence: fixtureFence({ openId: "open-A" }) }),
    basis: null,
    consumed: [],
    clock: { now: () => new Date().toISOString() },
    ids: { mint: () => crypto.randomUUID() },
    work: {} as CommandContext["work"],
    selectWork: vi.fn(async () => doc) as CommandContext["selectWork"],
    read: { receipts: () => receipts },
  };
  return {
    ctx,
    get executor() {
      return executor;
    },
    /** Recheck at apply: the write entry, not a flag on the preview. */
    apply: () => {
      current = executors.apply;
      executor = current();
    },
    /** Revit reports this document changed; the host's mark moves. */
    documentChanged: async () => {
      const before = marks.changedAt(ref);
      for (const listener of listeners)
        listener({
          kind: "event",
          sessionId: "A",
          eventName: "document-changed",
          changedDocuments: [ref],
        } as never);
      await vi.waitFor(() => expect(marks.changedAt(ref)).not.toBe(before));
    },
    /** A new host process: a fresh bridge and mark holder, so observedSince moves. */
    restart: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      bridge = makeBridge();
      marks = testDocumentMarks(bridge);
      executor = current();
    },
    run,
    receipts,
    recordPreview: (id: string, result: unknown, key = "families.apply.preview") =>
      receipts.push({
        id,
        key,
        caller: ctx.caller,
        target: ctx.admission.target,
        input: ctx.admission.input,
        basis: ctx.basis,
        effects: [],
        consumes: [],
        claims: [],
        steps: [],
        prepared: { state: "unprepared" },
        recovery: [],
        retirements: "none",
        startedAt: new Date().toISOString(),
        state: "succeeded",
        result: writePreviewSchema.parse(result),
      }),
    evidence: (value: unknown) => {
      evidence = value;
    },
    change: () => {
      request = "changed";
    },
  };
}

test("preview exposes a derived request without running the write; changed derivation refuses apply", async () => {
  const f = await fixture();
  const binding = await f.executor.bind(f.ctx);
  expect(binding.effects).toEqual([]);
  const prepared = await settle(bindingStep(() => binding.prepare?.()));
  const preview = await runOwned(f.executor.run(f.ctx, { prepared } as ActionExecution));
  expect(preview).toMatchObject({ previewOnly: true, derivedRequest: { request: "one" } });
  expect(f.run).not.toHaveBeenCalled();
  f.recordPreview("preview", preview);
  f.apply();
  const apply = await f.executor.bind(f.ctx);
  await expect(settle(bindingStep(() => apply.prepare?.()))).resolves.toMatchObject({
    seal: (preview as { seal: unknown }).seal,
  });
  f.change();
  await expect(settle(bindingStep(() => apply.preflight?.()))).rejects.toMatchObject({
    refusal: { code: "preview.stale" },
  });
  await expect(settle(bindingStep(() => apply.prepare?.()))).rejects.toThrow("Plan changed");
  expect(f.run).not.toHaveBeenCalled();
});

test("re-derived identical inputs apply; a changed dependency refuses before execution", async () => {
  const f = await fixture();
  const bound = await f.executor.bind(f.ctx);
  const preview = await runOwned(
    f.executor.run(f.ctx, {
      prepared: await settle(bindingStep(() => bound.prepare?.())),
    } as ActionExecution),
  );
  f.recordPreview("preview", preview);
  f.apply();
  f.evidence({ model: 1 });
  const apply = await f.executor.bind(f.ctx);
  await runOwned(
    f.executor.run(f.ctx, {
      prepared: await settle(bindingStep(() => apply.prepare?.())),
    } as ActionExecution),
  );
  expect(f.run).toHaveBeenCalledTimes(1);
  f.evidence({ model: 2 });
  await expect(settle(bindingStep(() => apply.prepare?.()))).rejects.toThrow("Plan changed");
  expect(f.run).toHaveBeenCalledTimes(1);
});

test("missing preview refuses before native execution", async () => {
  const f = await fixture();
  f.apply();
  const binding = await f.executor.bind(f.ctx);
  await expect(settle(bindingStep(() => binding.preflight?.()))).rejects.toMatchObject({
    refusal: { code: "preview.stale" },
  });
  await expect(settle(bindingStep(() => binding.prepare?.()))).rejects.toThrow(
    "Plan the current Work first",
  );
  expect(f.run).not.toHaveBeenCalled();
});

test("journal admission refuses foreign Work before binding a write", async () => {
  const f = await fixture();
  f.apply();
  const executor = f.executor;
  const bind = vi.fn((...args: Parameters<typeof executor.bind>) => executor.bind(...args));
  const journal = testJournal();
  journal.bindCommands({
    probe: async () => null,
    target: async () => documentKey,
    resolve: () => ({ ...executor, bind }),
  });
  await journal.invoke(
    {
      ...f.ctx.admission,
      id: "foreign-write",
      input: {
        work: {
          key: bindWork("families", fixtureDocumentKey("A/foreign")),
          revision: 1,
        },
      },
    },
    crossingOf(),
  );
  expect(await journal.wait("foreign-write")).toMatchObject({
    state: "failed",
    notDispatched: true,
    refusal: { code: "work.target", message: "Work belongs to another document" },
  });
  expect(bind).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});

test("a new Work revision invalidates the seal even when the request is identical", async () => {
  const f = await fixture();
  const bound = await f.executor.bind(f.ctx);
  const preview = await runOwned(
    f.executor.run(f.ctx, {
      prepared: await settle(bindingStep(() => bound.prepare?.())),
    } as ActionExecution),
  );
  f.recordPreview("preview", preview);
  f.apply();
  (f.ctx.admission.input.work as { revision: number }).revision++;
  const apply = await f.executor.bind(f.ctx);
  await expect(settle(bindingStep(() => apply.prepare?.()))).rejects.toThrow("Plan changed");
  expect(f.run).not.toHaveBeenCalled();
});

test("refetching the same dependency set in a different order preserves the preview", async () => {
  const f = await fixture();
  const a = { kind: "file" as const, probe: { path: "a" }, expected: "a1" };
  const b = { kind: "file" as const, probe: { path: "b" }, expected: "b1" };
  f.ctx.consumed = [a, b];
  const bound = await f.executor.bind(f.ctx);
  const preview = await runOwned(
    f.executor.run(f.ctx, {
      prepared: await settle(bindingStep(() => bound.prepare?.())),
    } as ActionExecution),
  );
  f.recordPreview("preview", preview);
  f.apply();
  f.ctx.consumed = [b, a, b];
  const apply = await f.executor.bind(f.ctx);
  await expect(settle(bindingStep(() => apply.prepare?.()))).resolves.toMatchObject({
    seal: (preview as { seal: unknown }).seal,
  });
});

test("write admission refuses a producer without a semantic projection", () => {
  expect(() =>
    workWriteBoundary(
      {
        definition: commands["families.apply"],
        prepared: z.unknown(),
        bind: async () => ({ effects: [] }),
        run: () => Effect.succeed(null),
      },
      detachedBridge(),
    ),
  ).toThrow("producer-owned seal projection");
});

test("re-pricing a changed preview remains a successful read and never runs a write", async () => {
  const f = await fixture();
  for (const id of ["preview-one", "preview-two"]) {
    f.ctx.admission.id = id;
    const bound = await f.executor.bind(f.ctx);
    const preview = await runOwned(
      f.executor.run(f.ctx, {
        prepared: await settle(bindingStep(() => bound.prepare?.())),
      } as ActionExecution),
    );
    expect(preview).toMatchObject({ previewOnly: true });
    f.recordPreview(id, preview);
    f.change();
  }
  expect(f.run).not.toHaveBeenCalled();
});

test("an older preview refuses changed request and Work; a fresh preview keeps its seal across 60 seconds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const f = await fixture();
    const capture = async () => {
      const bound = await f.executor.bind(f.ctx);
      const result = await runOwned(
        f.executor.run(f.ctx, {
          prepared: await settle(bindingStep(() => bound.prepare?.())),
        } as ActionExecution),
      );
      f.recordPreview(f.ctx.admission.id, result);
      return result as { seal: unknown };
    };
    await capture();
    f.change();
    (f.ctx.admission.input.work as { revision: number }).revision++;
    f.ctx.consumed = [{ kind: "file", probe: { path: "new" }, expected: "new" }];
    f.apply();
    const stale = await f.executor.bind(f.ctx);
    await expect(settle(bindingStep(() => stale.prepare?.()))).rejects.toMatchObject({
      refusal: { code: "preview.stale" },
      message: expect.stringContaining("requestHash, work, dependencies"),
    });
    // Capture again through the preview executor, then apply the exact same derived input.
    const fresh = await fixture();
    const bound = await fresh.executor.bind(fresh.ctx);
    const preview = writePreviewSchema.parse(
      await runOwned(
        fresh.executor.run(fresh.ctx, {
          prepared: await settle(bindingStep(() => bound.prepare?.())),
        } as ActionExecution),
      ),
    );
    fresh.recordPreview("fresh", preview);
    vi.setSystemTime(Date.now() + 60_000);
    fresh.apply();
    const apply = await fresh.executor.bind(fresh.ctx);
    const prepared = await settle(bindingStep(() => apply.prepare?.()));
    expect(prepared).toMatchObject({ seal: preview.seal });
    await runOwned(fresh.executor.run(fresh.ctx, { prepared } as ActionExecution));
    expect(fresh.run).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

/** Plan, then a change at each seal key; apply must say "Plan changed (key)" and never run the write. */
async function plannedThenApply() {
  const f = await fixture();
  const bound = await f.executor.bind(f.ctx);
  const plan = await runOwned(
    f.executor.run(f.ctx, {
      prepared: await settle(bindingStep(() => bound.prepare?.())),
    } as ActionExecution),
  );
  f.recordPreview("plan", plan);
  return { f, plan: plan as { seal: { documentMark: unknown } } };
}

test("a Revit change to the planned document changes the seal; apply refuses plan changed", async () => {
  const { f } = await plannedThenApply();
  await f.documentChanged();
  f.apply();
  const apply = await f.executor.bind(f.ctx);
  await expect(settle(bindingStep(() => apply.prepare?.()))).rejects.toThrow(
    "Plan changed; plan the current Work again (documentMark)",
  );
  expect(f.run).not.toHaveBeenCalled();
});

test("a host restart between plan and apply changes the sealed mark; apply refuses", async () => {
  const { f, plan } = await plannedThenApply();
  await f.restart();
  f.apply();
  const apply = await f.executor.bind(f.ctx);
  const refusal = settle(bindingStep(() => apply.prepare?.()));
  await expect(refusal).rejects.toThrow("(documentMark)");
  expect(plan.seal.documentMark).toMatchObject({ key: ref, changedAt: null });
  expect(f.run).not.toHaveBeenCalled();
});

test("a plan that goes stale after preflight is refused at prepare, before the write", async () => {
  const { f } = await plannedThenApply();
  f.apply();
  const apply = await f.executor.bind(f.ctx);
  await settle(bindingStep(() => apply.preflight?.())); // at preflight: still the planned Work
  await f.documentChanged(); // the person or Revit moves on between preflight and prepare
  await expect(settle(bindingStep(() => apply.prepare?.()))).rejects.toMatchObject({
    refusal: { code: "preview.stale" },
  });
  expect(f.run).not.toHaveBeenCalled();
});

test("a rehearsal receipt cannot arm apply: only the declared plan key seals", async () => {
  const f = await fixture();
  const bound = await f.executor.bind(f.ctx);
  const plan = await runOwned(
    f.executor.run(f.ctx, {
      prepared: await settle(bindingStep(() => bound.prepare?.())),
    } as ActionExecution),
  );
  f.recordPreview("rehearsal", plan, "schedule.rehearse");
  f.apply();
  const apply = await f.executor.bind(f.ctx);
  await expect(settle(bindingStep(() => apply.preflight?.()))).rejects.toMatchObject({
    refusal: { code: "preview.stale" },
  });
  await expect(settle(bindingStep(() => apply.prepare?.()))).rejects.toThrow(
    "Plan the current Work first",
  );
  expect(f.run).not.toHaveBeenCalled();
});

test("a change the host received but has not applied yet still refuses the sealed mark", async () => {
  let listener!: (event: never) => void;
  const bridge = detachedBridge({
    subscribe: (next: (event: never) => void) => ((listener = next), () => {}),
    list: Effect.promise(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20)); // the tail awaits bridge.list
      return [
        sessionView({
          sessionId: "A",
          connected: true,
          ...ownedSession,
          processId: 42,
          processStartUtcUnixMs: 1000,
          state: { openDocuments: [{ openId: "open-A", key: ref }] },
        }),
      ];
    }),
  } as never);
  const marks = testDocumentMarks(bridge);
  const sealed = { observedSince: marks.observedSince ?? null, changedAt: marks.changedAt(ref) };
  listener({
    kind: "event",
    sessionId: "A",
    eventName: "document-changed",
    changedDocuments: [ref],
  } as never);
  expect(marks.changedAt(ref), "the cache has not caught up").toBeNull();
  await expect(assertSealed(marks, ref, sealed)).rejects.toThrow("Plan changed (documentMark)");
});

test.each([
  "caller",
  "requestHash",
  "work",
  "documentMark",
  "incarnation",
  "dependencies",
] as const)("prepare independently rechecks sealed %s after bind", async (key) => {
  const f = await fixture();
  const previewBinding = await f.executor.bind(f.ctx);
  const preview = await runOwned(
    f.executor.run(f.ctx, {
      prepared: await settle(bindingStep(() => previewBinding.prepare?.())),
    } as ActionExecution),
  );
  f.recordPreview("preview", preview);
  f.apply();
  const apply = await f.executor.bind(f.ctx);
  const result = f.receipts[0].state === "succeeded" ? f.receipts[0].result : null;
  const seal = (result as { seal: Record<string, unknown> }).seal;
  seal[key] = key === "caller" ? { kind: "human", via: "cli" } : { tampered: true };
  await expect(settle(bindingStep(() => apply.prepare?.()))).rejects.toMatchObject({
    refusal: { code: "preview.stale" },
  });
  expect(f.run).not.toHaveBeenCalled();
});
