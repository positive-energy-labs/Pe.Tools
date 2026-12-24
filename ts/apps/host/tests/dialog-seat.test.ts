import type { ControlledActive, DocumentInfo } from "@pe/host-contracts/pe-revit-contract";
import { ActionJournal, RunRegistry, writer, type RequestIdentityValue } from "@pe/host-core";
import { FeedDepsNoopLayer } from "@pe/host-core/reads";
import { closeAllSharedPeDbs } from "@pe/host-internal/sqlite";
import { Context, Effect, Exit, Layer, Scope, Stream } from "effect";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  fakeSdk,
  openRevit,
  sessionCensus,
  type SdkReply,
} from "../../../tests/isolated-home/fake-sdk.ts";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { desktopHostLayer } from "../src/compose.ts";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";
import { instancesExecutors } from "../src/instances-actions.ts";
import { makeRevitLaunchStep } from "../src/local/contributions.ts";
import { classifyRevitCliOpState } from "../src/local/sdk-cli-step.ts";
import { MachineOwner, type MachineSources } from "../src/machine.ts";
import { settle } from "./effect-test.ts";

const revit = { id: "sdk-dialog", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const HWND = "9001";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const window = {
  childTexts: ["Save changes?"],
  handle: HWND,
  identity: {
    childTextDigest: "digest",
    childTexts: ["Save changes?"],
    handle: HWND,
    lifetime: "life-1",
    modal: true,
    observationId: "observed-1",
    observedAtUtc: "2026-12-24T10:00:00.000Z",
    ownerTitle: "Autodesk Revit",
    pid: revit.pid,
    processStartUtc: revit.processStartUtc,
    title: "Save changes",
    windowClass: "#32770",
  },
  modal: true,
  title: "Save changes",
  windowClass: "#32770",
};
const dialogs = (state: string, phase: string, windows: readonly unknown[] = []) => ({
  detail: null,
  expectSession: "/receipts/one.json",
  id: revit.id,
  lifecycle: null,
  nativeRequestId: null,
  phase,
  pid: revit.pid,
  processStartUtc: revit.processStartUtc,
  recentSessionEvent: null,
  requestId: null,
  sessionJournal: "/journal",
  state,
  target: null,
  windows,
});
const lease = {
  acquiredUtc: "2026-12-24T10:00:00.000Z",
  actor: "Pe.Tools",
  ahkState: "none",
  expiresUtc: "2026-12-24T10:02:00.000Z",
  targetPid: revit.pid,
  targetWindow: Number(HWND),
};
const granted: SdkReply = {
  result: { code: null, detail: null, lease, leaseId: "lease-1", status: "acquired" },
};
const refusedDismissal = (code: string, phase: string): SdkReply => ({
  exitCode: 3,
  diagnostics: [{ code, detail: `SDK said ${phase}` }],
  result: dialogs("refused", phase),
});

async function host(
  replies: Record<string, SdkReply>,
  read: readonly ControlledActive[] | null = null,
) {
  const dir = mkdtempSync(join(tmpdir(), "pe-dialog-seat-"));
  const sdk = fakeSdk(dir);
  sdk.say({
    replies: {
      "session list": sessionCensus([openRevit(revit, [])]),
      "doc list": { result: { state: "ok", documents: [] } },
      "session dialogs": { result: dialogs("ok", "listed", [window]) },
      "seat acquire": granted,
      "seat release": { result: { code: null, detail: null, status: "released" } },
      ...replies,
    },
  });
  const config = {
    ...resolveDesktopHostConfig(),
    revitState: {
      kind: "isolated" as const,
      recentsFile: join(dir, "recents.json"),
      sessionFilesRoot: join(dir, "sdk-files"),
      sdkEnv: {
        PE_SESSION_FILES_ROOT: join(dir, "sdk-files"),
        PE_SESSION_REGISTRY_ROOT: join(dir, "sdk-registry"),
        PATH: sdk.path,
      },
    },
  };
  const none = () => Effect.succeed([]);
  const machine = MachineOwner.layer(
    {
      events: Stream.never,
      host: () => Effect.succeed({} as never),
      peers: none,
      sessions: () => Effect.succeed(read ?? []),
      documents: () => Effect.succeed({ state: "ok", documents: [] }),
      holdings: none,
      attachments: none,
      years: none,
      update: {
        current: () => ({ status: "idle" }) as never,
        check: () => Effect.succeed({ status: "idle" } as never),
        observe: () => () => {},
      } as never,
    } satisfies MachineSources,
    { periodMs: 600_000 },
  );
  const scope = Scope.makeUnsafe();
  const close = () => settle(Scope.close(scope, Exit.void));
  cleanup.push(async () => {
    await close();
    closeAllSharedPeDbs();
    rmSync(dir, { recursive: true, force: true });
  });
  const layer = Layer.mergeAll(
    desktopHostLayer(config, {
      ports: {
        authorityDb: { path: join(dir, "pe.db") },
        cacheDb: { path: join(dir, "cache.db") },
        blobs: { rootDir: join(dir, "blobs") },
        contributions: { steps: [makeRevitLaunchStep("pe-revit-cli", config)] },
      },
    }),
    machine,
  );
  const ctx = await settle(Layer.build(layer).pipe(Scope.provide(scope)));
  if (read) {
    const owner = Context.get(ctx, MachineOwner);
    await settle(owner.start(() => () => {}).pipe(Scope.provide(scope)));
    await expect.poll(() => owner.current().revit.sessions?.length).toBe(read.length);
  }
  const journal = Context.get(ctx, ActionJournal);
  const identity: RequestIdentityValue = {
    requestId: randomUUID(),
    caller: { kind: "human", via: "local" },
    readOnly: false,
  };
  const by = await settle(
    writer(identity).pipe(Effect.provideService(RunRegistry, Context.get(ctx, RunRegistry))),
  );
  const commands = instancesExecutors({ config });
  const session = {
    selection: { id: revit.id },
    process: { pid: revit.pid, processStartUtc: revit.processStartUtc, executable: "Revit.exe" },
  };
  return {
    sdk,
    close,
    run: (key: string, input: object, options: { id?: string; wait?: boolean } = {}) =>
      settle(
        journal
          .execute(commands[key]!, { session, ...input }, by, options)
          .pipe(Effect.provide(ctx), Effect.provide(FeedDepsNoopLayer)),
      ),
    acts: () =>
      sdk.asked().flatMap((line) => {
        if (line.startsWith("seat ")) return [line.split(" ").slice(0, 2).join(" ")];
        return line.includes("--dismiss") ? ["dismiss"] : [];
      }),
  };
}
const errorOf = (receipt: object) => String("error" in receipt ? receipt.error : "");

describe("dismissing a Revit dialog", () => {
  test("takes the seat for that window, dismisses the expected dialog and gives the seat back", async () => {
    const h = await host({
      "session dialogs --dismiss": { result: dialogs("ok", "window-closed") },
    });
    const receipt = await h.run("instances.dialogs", { hwnd: HWND });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(h.acts()).toEqual(["seat acquire", "dismiss", "seat release"]);
    const asked = h.sdk.asked();
    expect(asked.find((line) => line.startsWith("seat acquire"))).toContain(
      `--hwnd ${HWND} --pid ${revit.pid} --holder-pid ${process.pid}`,
    );
    const dismissed = asked.find((line) => line.includes("--dismiss"));
    expect(dismissed).toContain("--lease lease-1");
    expect(dismissed).toContain("--expect-dialog observed-1");
    expect(asked.find((line) => line.startsWith("seat release"))).toContain("--lease lease-1");
  });

  test.each([
    ["session.dialog-lease-needed", "lease-needed"],
    ["session.dialog-inconclusive", "inconclusive"],
    ["session.dialog-identity-stale", "identity-stale"],
  ])("reports %s as not sent and still gives the seat back", async (code, phase) => {
    const h = await host({ "session dialogs --dismiss": refusedDismissal(code, phase) });
    const receipt = await h.run("instances.dialogs", { hwnd: HWND });
    expect(receipt.state).toBe("failed");
    expect(receipt.steps).toMatchObject([{ state: "failed", notDispatched: true }]);
    expect(errorOf(receipt)).toContain(code);
    expect(h.acts()).toEqual(["seat acquire", "dismiss", "seat release"]);
  });

  test("a dismissal sent with an unknown effect may have run", async () => {
    const h = await host({
      "session dialogs --dismiss": {
        exitCode: 1,
        diagnostics: [{ code: "session.dialog-dispatch-unknown", detail: "not confirmed" }],
        result: dialogs("failed", "inconclusive"),
      },
      "op result": { exitCode: 1, result: { state: "running", receipt: null, response: null } },
    });
    const receipt = await h.run("instances.dialogs", { hwnd: HWND });
    expect(receipt.state).toBe("unknown");
    expect(receipt.steps.at(-1)?.state).toBe("unknown");
    expect(errorOf(receipt)).toContain("may have run");
    expect(h.acts()).toEqual(["seat acquire", "dismiss", "seat release"]);
  });

  test.each([
    ["session.dialogs", "session.dialog-dispatch-unknown"],
    ["session.stop", "session.kill-unconfirmed"],
  ])("recovery keeps an unconfirmed %s unknown", (key, code) => {
    const response = {
      verdict: "failed",
      code,
      result: { state: "failed" },
    };
    expect(
      classifyRevitCliOpState("r1", {
        exitCode: 1,
        diagnostics: [],
        result: {
          state: "failed",
          requestId: "r1",
          receipt: { requestId: "r1", key, verdict: "failed" },
          response,
        } as never,
      }),
    ).toMatchObject({ kind: "unknown", dispatched: true });
  });

  test("names whoever holds the seat, sends nothing and takes nothing", async () => {
    const detail = "the seat is leased to 'driver' until 2026-12-24T10:05:00Z";
    const h = await host({
      "seat acquire": {
        exitCode: 3,
        diagnostics: [{ code: "seat.lease-held", detail }],
        result: { code: "seat.lease-held", detail, lease: null, leaseId: null, status: "refused" },
      },
    });
    const receipt = await h.run("instances.dialogs", { hwnd: HWND });
    expect(receipt.state).toBe("failed");
    expect(receipt.steps).toEqual([]);
    expect(errorOf(receipt)).toContain("Nothing was dismissed");
    expect(errorOf(receipt)).toContain("leased to 'driver' until");
    expect(h.acts()).toEqual(["seat acquire"]);
  });

  test("a dialog that is no longer open takes no seat", async () => {
    const h = await host({});
    const receipt = await h.run("instances.dialogs", { hwnd: "77" });
    expect(receipt.state).toBe("failed");
    expect(receipt.steps).toEqual([]);
    expect(errorOf(receipt)).toContain("no longer open");
    expect(h.acts()).toEqual([]);
  });

  const blockedDocuments: SdkReply = {
    exitCode: 3,
    diagnostics: [{ code: "doc.modal-blocked", detail: "blocked by 'Save changes'" }],
    result: { state: "refused", documents: [], unknown: true },
  };
  const controlled = openRevit(revit, []);
  test.each([
    [
      "a Revit whose own operation raised it and has waited past the queue bound",
      openRevit(revit, [], { bridge: { unresponsive: true } }),
      { id: revit.id },
    ],
    [
      "a Revit someone else started",
      {
        ...controlled,
        case: "observed-active",
        custody: "observed",
        bridge: { bridge: "answering", sessionDescriptor: null },
      },
      { pid: revit.pid },
    ],
  ])("the open dialog does not block its own dismissal in %s", async (_name, row, selection) => {
    const h = await host({
      "session list": sessionCensus([row]),
      "doc list": blockedDocuments,
      "session dialogs --dismiss": { result: dialogs("ok", "window-closed") },
    });
    const session = {
      selection,
      process: { pid: revit.pid, processStartUtc: revit.processStartUtc, executable: "Revit.exe" },
    };
    const receipt = await h.run("instances.dialogs", { hwnd: HWND, session });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(h.acts()).toEqual(["seat acquire", "dismiss", "seat release"]);
  });

  test("closing the host during a dismissal gives the seat back", async () => {
    const h = await host({
      "session dialogs --dismiss": { result: dialogs("ok", "window-closed"), waitMs: 60_000 },
    });
    await h.run("instances.dialogs", { hwnd: HWND }, { id: randomUUID(), wait: false });
    await expect.poll(h.acts, { timeout: 15_000 }).toEqual(["seat acquire", "dismiss"]);
    await h.close();
    expect(h.acts()).toEqual(["seat acquire", "dismiss", "seat release"]);
  });
});

test("stopping with an edited cloud model says Revit is still open and names the model", async () => {
  const detail =
    "--unsaved keep cannot save 1 document(s); nothing was stopped: Tower openId o-1: save ended 'refused' [doc.save-needs-local-file]";
  const h = await host({
    "session stop": {
      exitCode: 3,
      diagnostics: [{ code: "session.unsaved-unsaveable", detail }],
      result: {
        id: revit.id,
        state: "refused",
        phase: "blocked",
        legs: [{ name: "save", state: "refused", detail: "Tower" }],
      },
    },
  });
  const receipt = await h.run("instances.stop", { unsaved: "keep", force: false });
  expect(receipt.state).toBe("failed");
  expect(errorOf(receipt)).toContain(
    "Revit is still open and nothing was lost. Not saved: Tower openId o-1",
  );
  expect(h.sdk.asked().find((line) => line.startsWith("session stop"))).toContain("--unsaved keep");
});

test("a forced stop whose exit was not confirmed may have run", async () => {
  const h = await host({
    "session stop": {
      exitCode: 1,
      diagnostics: [
        { code: "session.kill-unconfirmed", detail: "forced process exit was not confirmed" },
      ],
      result: { id: revit.id, state: "failed", phase: "failed", legs: [] },
    },
    "op result": { exitCode: 1, result: { state: "running", receipt: null, response: null } },
  });
  const receipt = await h.run("instances.stop", { unsaved: "discard", force: true });
  expect(receipt.state, errorOf(receipt)).toBe("unknown");
  expect(receipt.steps.at(-1)?.state).toBe("unknown");
  expect(errorOf(receipt)).toContain("may have run");
});

const openTower: DocumentInfo = {
  centralFreshnessAtObservation: null,
  centralPath: null,
  changeRevision: 1,
  fence: { incarnationId: "inc-1", keyEpoch: 1, openId: "open-Tower" },
  hosts: null,
  isActive: true,
  isCloud: false,
  isDetached: false,
  isFamily: false,
  isWorkshared: false,
  key: "doc-tower" as DocumentInfo["key"],
  kind: "project",
  modelGuid: null,
  observedAtUtc: "2026-12-24T10:00:00.000Z",
  openId: "open-Tower",
  path: "/models/Tower.rvt",
  persistence: null,
  projectGuid: null,
  region: null,
  source: "doc-tower" as DocumentInfo["source"],
  stamp: { isModified: true, saves: 1 },
  supportedActions: null,
  title: "Tower",
  window: null,
};
const frozenRevit = openRevit(revit, [openTower], { bridge: { unresponsive: true } });
const silentRevit: ControlledActive = {
  ...openRevit(revit, []),
  bridge: { bridge: "unresponsive-endpoint" },
};
const stopped: SdkReply = { result: { id: revit.id, state: "ok", phase: "stopped", legs: [] } };
const forced = { unsaved: "discard", force: true };
const stops = (h: Awaited<ReturnType<typeof host>>) =>
  h.sdk.asked().filter((line) => line.startsWith("session stop"));

describe("force stopping a Revit that does not answer", () => {
  test("ends it and names the documents last read, without claiming to have checked them", async () => {
    const h = await host(
      { "session list": sessionCensus([frozenRevit]), "session stop": stopped },
      [frozenRevit],
    );
    const receipt = await h.run("instances.stop", forced);
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(stops(h)).toHaveLength(1);
    expect(stops(h)[0]).toContain("--unsaved discard");
    expect(stops(h)[0]).toContain("--force");
    const openDocuments =
      "The open documents could not be confirmed. Last read at 2026-12-24T10:00:00.000Z: Tower.";
    expect(receipt.steps.at(-1)?.input).toMatchObject({ openDocuments });
    expect(receipt).toMatchObject({ result: { openDocuments } });
    expect(receipt.consumes.map((item) => item.kind)).toEqual(["incarnation"]);
    expect(receipt.effects.some((item) => item.kind === "document")).toBe(false);
  });

  test("says so when no document reading exists, even if the exit stays unconfirmed", async () => {
    const h = await host({
      "session list": sessionCensus([silentRevit]),
      "session stop": {
        exitCode: 1,
        diagnostics: [{ code: "session.kill-unconfirmed", detail: "exit was not confirmed" }],
        result: { id: revit.id, state: "failed", phase: "failed", legs: [] },
      },
      "op result": { exitCode: 1, result: { state: "running", receipt: null, response: null } },
    });
    const receipt = await h.run("instances.stop", forced);
    expect(receipt.state, errorOf(receipt)).toBe("unknown");
    expect(receipt.steps.at(-1)?.input).toMatchObject({
      openDocuments:
        "The open documents could not be confirmed, and Pe.Tools has no earlier reading of them.",
    });
  });

  test("refuses another process that took the same id", async () => {
    const h = await host({ "session list": sessionCensus([frozenRevit]), "session stop": stopped });
    const process = {
      pid: revit.pid,
      processStartUtc: "2026-12-24T08:00:00.000Z",
      executable: "Revit.exe",
    };
    const again = {
      ...frozenRevit,
      process: { ...process, processStartUtc: revit.processStartUtc },
    };
    h.sdk.say({
      replies: {
        "session list --all": sessionCensus([{ ...again, process }]),
        "session list": sessionCensus([again]),
        "session stop": stopped,
      },
    });
    const session = { selection: { id: revit.id }, process };
    await expect(h.run("instances.stop", { ...forced, session })).rejects.toThrow(
      "matching this selection and process",
    );
    expect(stops(h)).toEqual([]);
  });

  test("keeping work still refuses", async () => {
    const h = await host({ "session list": sessionCensus([frozenRevit]), "session stop": stopped });
    await expect(h.run("instances.stop", { unsaved: "keep", force: true })).rejects.toThrow(
      "not answering with a complete census",
    );
    expect(stops(h)).toEqual([]);
  });

  test("a Revit that answers keeps its document check", async () => {
    const answering = openRevit(revit, [openTower]);
    const h = await host({ "session list": sessionCensus([answering]), "session stop": stopped });
    const receipt = await h.run("instances.stop", forced);
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(receipt.consumes.find((item) => item.kind === "census")?.expected).toMatchObject([
      { key: "doc-tower" },
    ]);
    expect(receipt.steps.at(-1)?.input).not.toHaveProperty("openDocuments");

    const torn = await host({
      "session list": sessionCensus([openRevit(revit, [{ ...openTower, fence: null }])]),
      "session stop": stopped,
    });
    await expect(torn.run("instances.stop", forced)).rejects.toThrow();
    expect(stops(torn)).toEqual([]);
  });
});
