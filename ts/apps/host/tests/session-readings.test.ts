import type { PublicSessionObservation } from "@pe/host-contracts/pe-revit-contract";
import { Effect, Layer } from "effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { fakeSdk, isolatedRevitState, openRevit } from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { DesktopHostConfig, resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { RevitOperatorClient, type RevitOperatorService } from "../src/local/revit-transport.ts";
import { makeSdkReadings } from "../src/session-route.ts";
import { settle } from "./effect-test.ts";

const started = openRevit(
  { id: "l-person", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" },
  [],
  { custody: "user-owned", pipeName: null, state: "launching" },
);
const ofPerson = { id: "l-person" };

function readingsOf(operator: object, dir = mkdtempSync(join(tmpdir(), "pe-session-readings-"))) {
  const config = {
    ...resolveDesktopHostConfig(),
    revitState: isolatedRevitState(dir, fakeSdk(dir)),
  };
  const listed: readonly PublicSessionObservation[] = [started];
  const service = {
    listSessions: async () => listed,
    verifyProcess: async ({ pid }: { pid: number }) => ({
      pid,
      alive: pid === 4242,
      matched: pid === 4242,
      actualStartTimeUtcTicks: started.process?.startTimeUtcTicks,
      actualExecutablePath: "C:\\Autodesk\\Revit 2026\\Revit.exe",
    }),
    ...operator,
  } as unknown as RevitOperatorService;
  return (request: object) =>
    settle(
      Effect.scoped(
        Effect.gen(function* () {
          const read = yield* makeSdkReadings(() => {
            throw new Error("unused");
          });
          return yield* read({ kind: "sdk", ...request } as Parameters<typeof read>[0]);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            DesktopHostConfig.layer(config),
            Layer.succeed(RevitOperatorClient, service),
          ),
        ),
      ),
    );
}

test("dialogs of a Revit whose add-in has not connected are read, by id and by pid", async () => {
  const pids: number[] = [];
  const read = readingsOf({
    seatDialogs: async (pid: number) => {
      pids.push(pid);
      return { pid, elevatedWindowRefused: false, dialogs: [] };
    },
  });
  for (const session of [ofPerson, { pid: 4242 }])
    expect(await read({ read: "dialogs", session })).toMatchObject({
      process: { pid: 4242 },
      dialogs: [],
      dialogsUnread: null,
    });
  expect(pids).toEqual([4242, 4242]);
});

test("windows it could not read are null with the reason, never an empty list", async () => {
  const failed = readingsOf({
    seatDialogs: async () => {
      throw new Error("UIA timed out");
    },
  });
  expect(await failed({ read: "dialogs", session: ofPerson })).toMatchObject({
    dialogs: null,
    dialogsUnread: "UIA timed out",
  });
  const elevated = readingsOf({
    seatDialogs: async (pid: number) => ({
      pid,
      elevatedWindowRefused: true,
      refusalReason: "Revit runs as administrator.",
      dialogs: [],
    }),
  });
  expect(await elevated({ read: "dialogs", session: ofPerson })).toMatchObject({
    dialogs: null,
    dialogsUnread: "Revit runs as administrator.",
  });
});

test.each(["dialogs", "logs", "ops"])(
  "%s of a session that is not there names the call that lists sessions",
  async (name) => {
    await expect(readingsOf({})({ read: name, session: { id: "gone" } })).rejects.toThrow(
      /op:instances\.read/,
    );
  },
);

test.each(["dialogs", "logs", "ops", "sessions"])(
  "%s fails with the SDK's reason when the session list fails",
  async (name) => {
    const read = readingsOf({
      listSessions: async () => {
        throw new Error("serve exited");
      },
    });
    await expect(read({ read: name, session: ofPerson })).rejects.toThrow(/serve exited/);
  },
);

test("logs that could not be read are a failure, not an empty tail", async () => {
  const read = readingsOf({
    getSessionLogs: async () => {
      throw new Error("log file is locked");
    },
  });
  await expect(read({ read: "logs", session: ofPerson })).rejects.toThrow(/locked/);
});

test("an op record that cannot be parsed is named beside the ones that can", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-session-ops-"));
  const claim = join(dir, "sdk", "products", "PeTools", "claims", "ab", "req-1");
  mkdirSync(claim, { recursive: true });
  writeFileSync(join(claim, "admit.json"), "{ cut off");
  const reading = await readingsOf({}, dir)({ read: "ops", session: ofPerson });
  expect(reading).toMatchObject({
    operations: [],
    unreadable: [expect.stringContaining("req-1")],
  });
});
