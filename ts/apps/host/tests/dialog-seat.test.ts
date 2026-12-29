import { parseProcessStartUtcToTicks } from "@pe/host-contracts/node/service-identity";
import type { PublicSessionObservation } from "@pe/host-contracts/pe-revit-contract";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vite-plus/test";
import {
  openModel,
  openRevit,
  sessionCensus,
  type SdkReply,
} from "../../../tests/isolated-home/fake-sdk.ts";
import { errorOf, sdkHost } from "./sdk-host.ts";

const revit = { id: "sdk-dialog", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const HWND = "9001";
const HWND_HEX = `0x${Number(HWND).toString(16)}`;
const dialogSnapshot = {
  hwndHex: HWND_HEX,
  pid: revit.pid,
  className: "#32770",
  title: "Save changes",
  bodyText: "Save changes?",
  isModal: true,
  buttons: [{ text: "Yes", automationId: "6" }],
  observationDigest: "obs-1",
};
const dialogsListed = {
  pid: revit.pid,
  elevatedWindowRefused: false,
  dialogs: [dialogSnapshot],
};
const leaseReply: SdkReply = {
  result: {
    leaseId: "lease-1",
    holder: "Pe.Tools",
    acquiredAtUtc: "2026-12-24T10:00:00.000Z",
    expiresAtUtc: "2026-12-24T10:02:00.000Z",
    revoked: false,
    targetPid: revit.pid,
    targetHwndHex: HWND_HEX,
  },
};
const seatOk: SdkReply = {
  result: { ok: true, outcome: "dismissed", detail: "done", verifiedDisappeared: true },
};
const verified = (actualExecutablePath: string): SdkReply => ({
  result: {
    pid: revit.pid,
    alive: true,
    matched: true,
    liveness: "alive",
    actualStartTimeUtcTicks: parseProcessStartUtcToTicks(revit.processStartUtc),
    actualExecutablePath,
  },
});
const stoppedReply: SdkReply = {
  result: {
    launchId: revit.id,
    processStop: {
      wasAlive: true,
      exitedCleanly: true,
      killed: false,
      confirmedDead: true,
    },
    shutdownRequestedProducts: ["Pe.Tools"],
    reconciledClaimCount: 0,
    startupDirectoryRetired: true,
    journalPath: "/journal",
    unsavedPolicy: "discard",
    seatReleased: true,
  },
};

async function host(
  replies: Record<string, SdkReply>,
  read: readonly PublicSessionObservation[] | null = null,
) {
  const h = await sdkHost(
    {
      "session list": sessionCensus([openRevit(revit, [])]),
      "doc list": { result: { documents: [] } },
      "session dialogs": { result: dialogsListed },
      "seat acquire": leaseReply,
      "seat release": seatOk,
      ...replies,
    },
    { read },
  );
  const session = {
    selection: { id: revit.id },
    process: { pid: revit.pid, processStartUtc: revit.processStartUtc, executable: "Revit.exe" },
  };
  return {
    ...h,
    run: (key: string, input: object, options: { id?: string; wait?: boolean } = {}) =>
      h.run(key, { session, ...input }, options),
    acts: () =>
      h.sdk
        .calls()
        .map((c) => c.method)
        .filter((m) => /^seat\.(acquire|press|dismiss|release)$/.test(m)),
  };
}

const close = { hwnd: HWND, close: true };
const byPid = (pid = revit.pid) => ({
  selection: { pid },
  process: { pid, processStartUtc: revit.processStartUtc, executable: "Revit.exe" },
});
type Receipt = {
  readonly window: { readonly title: string; readonly bodyText: string; readonly addin?: unknown };
  readonly answer: unknown;
  readonly disappeared: boolean;
  readonly remaining: readonly unknown[] | null;
  readonly remainingUnread: string | null;
};
const resultOf = (receipt: object) => (receipt as { readonly result: Receipt }).result;

describe("answering a Revit dialog", () => {
  test("presses the named button of that window, gives the seat back and says what it did", async () => {
    const h = await host({ "seat.press": seatOk });
    const receipt = await h.run("instances.answer", { hwnd: HWND, press: "Yes" });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(h.acts()).toEqual(["seat.acquire", "seat.press", "seat.release"]);
    const calls = h.sdk.calls();
    expect(calls.find((c) => c.method === "seat.press")?.params).toEqual({
      pid: revit.pid,
      hwndHex: HWND_HEX,
      buttonText: "Yes",
      expectedObservationDigest: "obs-1",
      leaseId: "lease-1",
    });
    expect(calls.find((c) => c.method === "seat.release")?.params).toMatchObject({
      leaseId: "lease-1",
    });
    expect(resultOf(receipt)).toEqual({
      window: { hwndHex: HWND_HEX, title: "Save changes", bodyText: "Save changes?" },
      answer: { pressed: "Yes" },
      disappeared: true,
      remaining: [dialogSnapshot],
      remainingUnread: null,
    });
  });

  test("close sends the window close and presses no button", async () => {
    const h = await host({ "seat.dismiss": seatOk });
    const receipt = await h.run("instances.answer", { hwnd: HWND_HEX.toUpperCase(), close: true });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(h.acts()).toEqual(["seat.acquire", "seat.dismiss", "seat.release"]);
    expect(h.sdk.calls().find((c) => c.method === "seat.dismiss")?.params).toMatchObject({
      hwndHex: HWND_HEX,
      action: "close",
    });
    expect(resultOf(receipt).answer).toEqual({ closed: true });
  });

  test.each([
    ["one a person started", { custody: "user-owned" }],
    ["one another checkout started", { sourceRoot: "/repo/other" }],
    ["one whose add-in has not connected", { pipeName: null, state: "launching" as const }],
  ])("answers %s by pid", async (_name, over) => {
    const h = await host({
      "session list": sessionCensus([openRevit(revit, [], over)]),
      "seat.press": seatOk,
    });
    const receipt = await h.run("instances.answer", {
      hwnd: HWND,
      press: "Yes",
      session: byPid(),
    });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
  });

  test("answers a Revit no session lists, by pid", async () => {
    const h = await host({
      "session list": sessionCensus([]),
      "process.verify": verified("C:\\Program Files\\Autodesk\\Revit 2026\\Revit.exe"),
      "seat.press": seatOk,
    });
    const receipt = await h.run("instances.answer", {
      hwnd: HWND,
      press: "Yes",
      session: byPid(),
    });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
  });

  test("refuses a pid that is not Revit and names the next call", async () => {
    const h = await host({
      "session list": sessionCensus([]),
      "process.verify": verified("C:\\Windows\\notepad.exe"),
    });
    await expect(h.run("instances.answer", { ...close, session: byPid() })).rejects.toThrow(
      /No running Revit is process 4242.*op:instances\.read/,
    );
    expect(h.acts()).toEqual([]);
  });

  test("refuses when another Revit took the pid", async () => {
    const h = await host({});
    const stale = byPid();
    await expect(
      h.run("instances.answer", {
        ...close,
        session: {
          ...stale,
          process: { ...stale.process, processStartUtc: "2026-12-24T08:00:00.000Z" },
        },
      }),
    ).rejects.toThrow(/another took its place.*op:instances\.read/);
    expect(h.acts()).toEqual([]);
  });

  test("a press Revit took but whose window stayed is a receipt, not a failure", async () => {
    const h = await host({
      "seat.press": {
        result: { ok: false, outcome: "press-unconfirmed", verifiedDisappeared: false },
      },
    });
    const receipt = await h.run("instances.answer", { hwnd: HWND, press: "Yes" });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(resultOf(receipt)).toMatchObject({ disappeared: false, remaining: [dialogSnapshot] });
  });

  test("a button the window does not have fails with the ones it has", async () => {
    const h = await host({
      "seat.press": {
        result: {
          ok: false,
          outcome: "button-not-found",
          detail: "No button 'Maybe'. Available: Yes",
        },
      },
    });
    const receipt = await h.run("instances.answer", { hwnd: HWND, press: "Maybe" });
    expect(receipt.state).toBe("failed");
    expect(errorOf(receipt)).toContain("Available: Yes");
    expect(h.acts()).toEqual(["seat.acquire", "seat.press", "seat.release"]);
  });

  test("names whoever holds the seat, sends nothing and takes nothing", async () => {
    const h = await host({
      "seat acquire": {
        error: { message: "SEAT_BUSY: the seat is leased to 'driver' until 2026-12-24T10:05:00Z" },
      },
    });
    const receipt = await h.run("instances.answer", close);
    expect(receipt.state).toBe("failed");
    expect(errorOf(receipt)).toContain("leased to 'driver'");
    expect(h.acts()).toEqual(["seat.acquire"]);
  });

  test("a window that is no longer open takes no seat and lists what is open", async () => {
    const h = await host({});
    const receipt = await h.run("instances.answer", { hwnd: "77", close: true });
    expect(receipt.state).toBe("failed");
    expect(receipt.steps).toEqual([]);
    expect(errorOf(receipt)).toContain("no longer open");
    expect(errorOf(receipt)).toContain(HWND_HEX);
    expect(h.acts()).toEqual([]);
  });

  test("windows that could not be read are a refusal with the reason", async () => {
    const h = await host({ "session dialogs": { error: { message: "UIA timed out" } } });
    const receipt = await h.run("instances.answer", close);
    expect(receipt.state).toBe("failed");
    expect(errorOf(receipt)).toMatch(/UIA timed out.*op:instances\.read/);
    expect(h.acts()).toEqual([]);
  });

  test("closing the host during an answer gives the seat back", async () => {
    const h = await host({
      "seat.dismiss": { ...seatOk, waitMs: 60_000 },
    });
    await h.run("instances.answer", close, { id: randomUUID(), wait: false });
    await expect.poll(h.acts, { timeout: 15_000 }).toEqual(["seat.acquire", "seat.dismiss"]);
    await h.close();
    expect(h.acts()).toEqual(["seat.acquire", "seat.dismiss", "seat.release"]);
  });
});

test("a vendor's helper window in a person's Revit does not hide its open models", async () => {
  const monitor = { ...dialogSnapshot, title: "Monitor", bodyText: "", buttons: [] };
  const row = { ...openRevit(revit, [], { custody: "user-owned" }), dialogs: [monitor] };
  const h = await sdkHost({}, { read: [row], documents: [openModel({ title: "Tower" })] });
  const session = h.machine().revit.sessions?.[0];
  expect(session?.row).toMatchObject({ custody: "observed", dialogs: [{ title: "Monitor" }] });
  expect(session?.documents).toHaveLength(1);
});

describe("stopping and resetting controlled vs user_owned sessions", () => {
  const openTower = openModel({ title: "Tower" });
  const frozenRevit = openRevit(revit, [openTower], { unresponsive: true });
  const forced = { unsaved: "discard", force: true };
  const stops = (h: Awaited<ReturnType<typeof host>>) =>
    h.sdk.calls().filter((c) => c.method === "session.stop");

  test("force stops a non-answering controlled Revit via session.stop", async () => {
    const h = await host(
      { "session list": sessionCensus([frozenRevit]), "session stop": stoppedReply },
      [frozenRevit],
    );
    const receipt = await h.run("instances.stop", forced);
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(stops(h)).toHaveLength(1);
    expect(stops(h)[0]?.params).toMatchObject({ launchId: revit.id, force: true });
  });

  test("refuses to stop a user_owned (observed) session at the custody gate", async () => {
    const userOwned = openRevit(revit, [openTower], { custody: "user_owned" });
    const h = await host({
      "session list": sessionCensus([userOwned]),
      "session stop": stoppedReply,
    });
    await expect(
      h.run("instances.stop", {
        ...forced,
        session: {
          selection: { pid: revit.pid },
          process: {
            pid: revit.pid,
            processStartUtc: revit.processStartUtc,
            executable: "Revit.exe",
          },
        },
      }),
    ).rejects.toThrow(/user-owned/i);
    expect(stops(h)).toEqual([]);
  });

  test("refuses another process incarnation that took the same id", async () => {
    const h = await host({
      "session list": sessionCensus([frozenRevit]),
      "session stop": stoppedReply,
    });
    const otherProc = {
      pid: revit.pid,
      processStartUtc: "2026-12-24T08:00:00.000Z",
      executable: "Revit.exe",
    };
    const session = { selection: { id: revit.id }, process: otherProc };
    await expect(h.run("instances.stop", { ...forced, session })).rejects.toThrow(
      /process incarnation/i,
    );
    expect(stops(h)).toEqual([]);
  });

  test("normal stop discards and verifies open documents", async () => {
    const answering = openRevit(revit, [openTower]);
    const h = await host({
      "session list": sessionCensus([answering]),
      "doc list": { result: { documents: [openTower] } },
      "session stop": stoppedReply,
    });
    const receipt = await h.run("instances.stop", { unsaved: "discard", force: false });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(stops(h)).toHaveLength(1);
    expect(stops(h)[0]?.params).toMatchObject({ launchId: revit.id, force: false });
  });
});
