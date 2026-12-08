import { NodeServices } from "@effect/platform-node";
import { Context, Effect, Layer, PubSub } from "effect";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import type { Machine } from "@pe/agent-contracts";
import type { ClockStamp } from "@pe/runtime";
import type { HostBridgeEvent } from "@pe/host-internal/bridge";
import { HomeFiles } from "@pe/host-internal/home-files";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { PictureCaptureStore } from "../src/captures-route.ts";
import { HostDocumentMarks } from "../src/document-marks.ts";
import { hostState } from "../src/host-ownership.ts";
import { MachineOwner, unavailableShare, type MachineSources } from "../src/machine.ts";
import { buildRuns } from "../src/runs.ts";
import { makeHostPeRoutes } from "../src/pe-services.ts";
import { createReceiptExport } from "../src/receipt-export.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { unreadLeg } from "../src/update-reader.ts";
import {
  detachedBridge,
  effectTest,
  liftLegs,
  machineOwner,
  type PromiseMachineSources,
} from "./effect-test.ts";

vi.mock("../src/runs.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runs.ts")>();
  return { ...actual, buildRuns: vi.fn(actual.buildRuns) };
});

const update = {
  plan: null,
  receipt: null,
  requestId: null,
  admittedPlanId: null,
  planLeg: unreadLeg(),
  receiptLeg: unreadLeg(),
  lifecycle: { state: "idle" as const },
  showUpdateResult: false,
  automatic: false,
};
const sources = (census: { failing: boolean }): PromiseMachineSources => ({
  actions: async () => [],
  host: async () => {
    throw Error("no host record");
  },
  peers: async () => [],
  sessions: async () => {
    if (census.failing) throw Error("census unavailable");
    return [];
  },
  documents: async () => {
    throw Error("no documents");
  },
  holdings: async () => null,
  attachments: async () => [],
  years: async () => [2026],
  update: {
    automaticPending: () => false,
    timings: async () => null,
    observe: () => () => {},
    stopping: () => {},
    announce: () => {},
    setAutomatic: async () => update,
    current: () => update,
    refresh: async () => update,
    apply: async () => update,
  },
  share: unavailableShare,
});

test("a Machine sampling tick moves only the sample; an actionable change moves the revision once", async () => {
  const census = { failing: false };
  const machine = machineOwner(sources(census), { periodMs: 60_000 });
  const stamps: ClockStamp[] = [];
  const stop = machine.observe((_, clock) => stamps.push(clock));
  try {
    const at = async () => {
      await machine.refresh();
      return stamps.at(-1)!;
    };
    const first = await at();
    const sampled = await at();
    // Same sessions, new observedAtUtc: a new sample, no actionable revision.
    expect(sampled).toEqual({ revision: first.revision, sample: first.sample + 1 });
    census.failing = true;
    const failed = await at();
    expect(failed.revision).toBe(first.revision + 1);
    const again = await at();
    expect(again.revision).toBe(failed.revision);
    expect(again.sample).toBeGreaterThan(failed.sample);
  } finally {
    stop();
  }
});

test("update events publish on the last Revit census basis and request a new census", async () => {
  const legs = sources({ failing: false });
  const originalSession = {
    case: "observed-active",
    custody: "observed",
    execution: null,
    process: { pid: 42, processStartUtc: "2026-12-07T00:00:00.000Z", executable: "Revit.exe" },
    bridge: { bridge: "missing-endpoint" },
    observedAtUtc: "2026-12-07T00:00:00.000Z",
    shape: {
      payload: "installed",
      reload: "none",
      posture: "foreground",
      quarantine: false,
      purpose: "interactive",
    },
    year: 2026,
  } as const;
  let sessions = [originalSession];
  legs.sessions = async () => sessions;
  let currentUpdate = update;
  let emitUpdate!: Parameters<MachineSources["update"]["observe"]>[0];
  legs.update.current = () => currentUpdate;
  legs.update.observe = (accept) => {
    emitUpdate = accept;
    return () => {};
  };
  let basis = 0;
  const firstCensus = Promise.withResolvers<void>();
  const nextCensus = Promise.withResolvers<void>();
  const published = vi.fn();
  const shellPublication = vi.fn(() => {
    const captured = basis;
    return (value: Machine) => {
      if (captured !== basis) return;
      published(value);
      if (basis === 0) firstCensus.resolve();
      else nextCensus.resolve();
    };
  });
  const machine = machineOwner(legs, { shellPublication, periodMs: 60_000 });
  const stop = machine.observe(() => {});
  try {
    await firstCensus.promise;
    expect(shellPublication).toHaveBeenCalledTimes(1);
    currentUpdate = { ...update, automatic: true };
    emitUpdate(currentUpdate);
    expect(published).toHaveBeenCalledTimes(2);
    expect(published.mock.lastCall?.[0]).toMatchObject({
      update: currentUpdate,
      revit: { sessions: [expect.objectContaining({ row: originalSession })] },
    });
    expect(shellPublication).toHaveBeenCalledTimes(1);

    basis++;
    sessions = [];
    currentUpdate = { ...currentUpdate, showUpdateResult: true };
    emitUpdate(currentUpdate);
    expect(published).toHaveBeenCalledTimes(2);
    expect(shellPublication).toHaveBeenCalledTimes(1);

    await nextCensus.promise;
    expect(published.mock.lastCall?.[0]).toMatchObject({
      update: currentUpdate,
      revit: { sessions: [] },
    });
  } finally {
    stop();
  }
});

effectTest(
  "one Machine census builds its rows once, purely, and commits frame and rows atomically",
  () =>
    Effect.gen(function* () {
      const directory = yield* Effect.tryPromise(() =>
        mkdtemp(join(tmpdir(), "pe-notice-census-")),
      );
      const previousLocalAppData = process.env.LOCALAPPDATA;
      process.env.LOCALAPPDATA = directory;
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const events = yield* PubSub.unbounded<HostBridgeEvent>();
            const bridge = detachedBridge({
              events,
              list: Effect.succeed([]),
              snapshot: () => Effect.succeed({ connected: false }),
              subscribe: () => () => {},
            });
            const telemetry = createReceiptExport({
              journal: yield* ActionJournalService,
              root: stateFixture(directory),
              stamps: { host: null, web: null },
            });
            yield* Effect.addFinalizer(() => Effect.promise(() => telemetry.close()));
            const { register, machineSpec, shell } = yield* makeHostPeRoutes(
              "http://127.0.0.1:0",
              bridge,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              telemetry,
            ).pipe(
              Effect.provide(HostDocumentMarks.none),
              Effect.provide(HomeFiles.layer(hostState().home)),
              Effect.provide(PictureCaptureStore.layer()),
            );
            const census = { failing: false };
            const live = Context.get(
              yield* Layer.build(
                MachineOwner.layer(liftLegs(sources(census)), {
                  ...machineSpec.options,
                  periodMs: 60_000,
                }),
              ),
              MachineOwner,
            );
            const project = vi.spyOn(shell, "project");
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            try {
              const release = register.start();
              yield* Effect.addFinalizer(() => Effect.sync(release));
              yield* live.refresh;
              vi.advanceTimersByTime(60);
            } finally {
              vi.useRealTimers();
            }
            // Projecting Register rows is pure.
            project.mockClear();
            buildRuns({ threads: [], works: [], receipts: [], machine: null }, 0);
            expect(project).not.toHaveBeenCalled();
            const before = shell.read();
            vi.mocked(buildRuns).mockClear();
            census.failing = true;
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            try {
              yield* live.refresh;
              // Inside the 50 ms settle the census has committed nothing: frame and rows are both old.
              expect(project).not.toHaveBeenCalled();
              expect(shell.read().Machine).toBe(before.Machine);
              expect(shell.read().Runs).toBe(before.Runs);
              vi.advanceTimersByTime(60);
            } finally {
              vi.useRealTimers();
            }
            expect(vi.mocked(buildRuns)).toHaveBeenCalledTimes(1);
            // One commit carries the new frame and the rows built for it.
            expect(project).toHaveBeenCalledTimes(1);
            const [{ rows, Machine: frame }] = project.mock.calls[0]!;
            expect(frame?.kind).toBe("success");
            expect(rows).toEqual(vi.mocked(buildRuns).mock.results[0]!.value);
            const after = shell.read();
            expect(after.Machine).not.toBe(before.Machine);
            expect(after.Machine.outcome).toMatchObject({
              kind: "success",
              value: { legs: { sessions: { error: "Error: census unavailable" } } },
            });
          }),
        ).pipe(
          Effect.provide(ActionJournalService.live(null, stateFixture(directory))),
          Effect.provide(NodeServices.layer),
        );
      } finally {
        if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = previousLocalAppData;
        yield* Effect.promise(() =>
          rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(
            () => {},
          ),
        );
      }
    }),
  30_000,
);
