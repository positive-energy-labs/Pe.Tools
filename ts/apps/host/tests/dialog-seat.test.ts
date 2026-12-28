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
  result: { ok: true, outcome: "dismissed", detail: "done" },
};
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
        .filter((m) => m === "seat.acquire" || m === "seat.dismiss" || m === "seat.release"),
  };
}

describe("dismissing a Revit dialog", () => {
  test("takes the seat for that window, dismisses the expected dialog and gives the seat back", async () => {
    const h = await host({ "seat.dismiss": seatOk });
    const receipt = await h.run("instances.dialogs", { hwnd: HWND });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(h.acts()).toEqual(["seat.acquire", "seat.dismiss", "seat.release"]);
    const calls = h.sdk.calls();
    expect(calls.find((c) => c.method === "seat.acquire")?.params).toMatchObject({
      targetPid: revit.pid,
    });
    expect(calls.find((c) => c.method === "seat.dismiss")?.params).toMatchObject({
      pid: revit.pid,
      hwndHex: HWND_HEX,
      action: "close",
      expectedObservationDigest: "obs-1",
      leaseId: "lease-1",
    });
    expect(calls.find((c) => c.method === "seat.release")?.params).toMatchObject({
      leaseId: "lease-1",
    });
  });

  test("refuses a user_owned (observed) session at the custody gate without taking a seat", async () => {
    const userOwned = openRevit(revit, [], { custody: "user_owned" });
    const h = await host({
      "session list": sessionCensus([userOwned]),
      "seat.dismiss": seatOk,
    });
    await expect(
      h.run("instances.dialogs", {
        hwnd: HWND,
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
    expect(h.acts()).toEqual([]);
  });

  test("names whoever holds the seat, sends nothing and takes nothing", async () => {
    const h = await host({
      "seat acquire": {
        error: { message: "SEAT_BUSY: the seat is leased to 'driver' until 2026-12-24T10:05:00Z" },
      },
    });
    const receipt = await h.run("instances.dialogs", { hwnd: HWND });
    expect(receipt.state).toBe("failed");
    expect(errorOf(receipt)).toContain("leased to 'driver'");
    expect(h.acts()).toEqual(["seat.acquire"]);
  });

  test("a dialog that is no longer open takes no seat", async () => {
    const h = await host({});
    const receipt = await h.run("instances.dialogs", { hwnd: "77" });
    expect(receipt.state).toBe("failed");
    expect(receipt.steps).toEqual([]);
    expect(errorOf(receipt)).toContain("no longer open");
    expect(h.acts()).toEqual([]);
  });

  test("closing the host during a dismissal gives the seat back", async () => {
    const h = await host({
      "seat.dismiss": { ...seatOk, waitMs: 60_000 },
    });
    await h.run("instances.dialogs", { hwnd: HWND }, { id: randomUUID(), wait: false });
    await expect.poll(h.acts, { timeout: 15_000 }).toEqual(["seat.acquire", "seat.dismiss"]);
    await h.close();
    expect(h.acts()).toEqual(["seat.acquire", "seat.dismiss", "seat.release"]);
  });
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
