import { NodeServices } from "@effect/platform-node";
import { Context, Effect, Layer, PubSub } from "effect";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import type { ClockStamp } from "@pe/runtime";
import type { HostBridgeEvent } from "@pe/host-internal/bridge";
import { HomeFiles } from "@pe/host-internal/home-files";
import { mkdtemp, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { PictureCaptureStore } from "../src/captures-route.ts";
import { HostDocumentMarks } from "../src/document-marks.ts";
import { hostState } from "../src/host-ownership.ts";
import { Spawner } from "../src/harness/spawner.ts";
import { MachineOwner, unavailableShare } from "../src/machine.ts";
import { noticeRows } from "../src/notice-feed.ts";
import { makeHostPeRoutes } from "../src/pe-routes.ts";
import { createReceiptExport } from "../src/receipt-export.ts";
import { ActionJournalService } from "../src/receipt-services.ts";
import { unreadLeg } from "../src/update-reader.ts";
import {
  detachedBridge,
  liftLegs,
  machineOwner,
  registryService,
  type PromiseMachineSources,
} from "./effect-test.ts";

vi.mock("../src/notice-feed.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/notice-feed.ts")>();
  return { ...actual, noticeRows: vi.fn(actual.noticeRows) };
});

const update = {
  plan: null,
  receipt: null,
  requestId: null,
  admittedPlanId: null,
  planLeg: unreadLeg(),
  receiptLeg: unreadLeg(),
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
  providers: async () => ({ providers: [] }),
  update: {
    automaticPending: () => false,
    announce: () => {},
    setAutomatic: async () => update,
    current: () => update,
    refresh: async () => update,
    apply: async () => update,
  },
  share: unavailableShare,
  targets: { targets: () => [], subscribe: () => () => {} },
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

test("one Machine census builds the notice rows exactly once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pe-notice-census-"));
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = directory;
  try {
    // effect-edge: island, phase 5
    await Effect.runPromise(
      Effect.scoped(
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
          const { notices, machineSpec } = yield* makeHostPeRoutes(
            "http://127.0.0.1:0",
            bridge,
            registryService(),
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
          notices.start();
          yield* live.refresh;
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 120)));
          vi.mocked(noticeRows).mockClear();
          census.failing = true;
          yield* live.refresh;
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 120)));
          expect(vi.mocked(noticeRows)).toHaveBeenCalledTimes(1);
          notices.close();
        }),
      ).pipe(
        Effect.provide(ActionJournalService.live(null, stateFixture(directory))),
        Effect.provide(Spawner.live),
        Effect.provide(NodeServices.layer),
      ),
    );
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(
      () => {},
    );
  }
}, 30_000);
