/// <reference lib="es2023.array" />
// @vitest-environment jsdom
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { SessionCard, SessionRow } from "#/components/lang/session";
import { PHASE_TONE, custodyOf, executionRefusal, phaseOf, pidOf } from "#/machine/session";
import { discoveryMachine, machineInventory } from "@pe/agent-contracts";
import { z } from "zod";
import { discoveryMachineSchema } from "../../../../packages/agent-contracts/src/discovery-machine.ts";
import { cleanup, render, screen, within } from "@testing-library/react";
import { beforeEach, afterEach, expect, test, vi } from "vite-plus/test";
import { sdkSchema } from "@pe/host-contracts/decoders";
import { peFind } from "../../../../packages/mcps/src/pea/capability-tools.ts";
import { fakeRuntimeHost } from "../../../../packages/mcps/tests/runtime-host-fixture.ts";
import { machineOwner, type PromiseMachineSources } from "../../../host/tests/effect-test.ts";
import { BACKGROUND_BOOTING, BAY_YOURS_25, CHECKOUT_HOT, MACHINE_SEEDS } from "./open-examples";
import { factsOf } from "./lifecycle";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.querySelector("pe-bind")?.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("only this host's starting Revit asks the person to wait for documents", () => {
  const foreign = {
    ...CHECKOUT_HOT,
    documents: null,
    row: {
      ...CHECKOUT_HOT.row,
      execution: { allowed: false, code: "runtime.foreign", detail: "Foreign runtime" },
    },
  };
  for (const [anchor, session] of [
    ["foreign", foreign],
    ["starting", BACKGROUND_BOOTING],
  ] as const) {
    render(<SessionCard session={session} anchor={anchor} facts={factsOf(session)} />);
  }
  const foreignCard = within(document.querySelector('[data-key="foreign"]')!);
  expect(foreignCard.getByText("This host cannot read its documents")).toBeTruthy();
  expect(
    foreignCard.getByText(`Read them from the host for session ${foreign.row.id}`),
  ).toBeTruthy();
  expect(foreignCard.queryByText(/documents unknown|once its bridge answers/i)).toBeNull();
  const startingCard = within(document.querySelector('[data-key="starting"]')!);
  expect(startingCard.getByText("its documents are read once its bridge answers")).toBeTruthy();
});

test("F8: web rows and pe_find preserve the same Machine identities, access and unknown evidence", async () => {
  fakeRuntimeHost("http://127.0.0.1:9");
  const seed = Object.values(MACHINE_SEEDS).find((r) => r.state === "ready")!;
  if (seed.state !== "ready") throw Error("fixture missing");
  if (BAY_YOURS_25.row.case !== "observed-active") throw Error("observed fixture missing");
  const observed = BAY_YOURS_25.row;
  const foreign = {
    ...observed,
    process: { ...observed.process, pid: 43 },
    execution: { allowed: false, code: "runtime.foreign", detail: "Foreign runtime" },
    shape: { ...observed.shape, posture: "background" as const },
  };
  const disconnected = { ...observed, process: { ...observed.process, pid: 44 } };
  const controlled = {
    ...CHECKOUT_HOT.row,
    bridge: {
      ...CHECKOUT_HOT.row.bridge,
      documents: [{ ...CHECKOUT_HOT.documents![0]!, persistence: null }],
    },
  };
  const holdingsUnknown = {
    ...controlled,
    id: "holdings-unread",
    process: { ...controlled.process, pid: 46 },
    bridge: { ...controlled.bridge, documents: null },
  };
  const failed = sdkSchema("SessionObservation").parse({
    ...controlled,
    case: "failed-receipt" as const,
    id: "failed-payload",
    detail: "Payload failed",
    execution: { allowed: false, code: "session.boot-blocked", detail: "Payload failed" },
    failure: {
      source: "journal" as const,
      event: "failed",
      journalFile: "journal",
      message: "Payload failed",
      process: { ...controlled.process, pid: 47 },
    },
  });
  const knownHoldings = [
    {
      openId: controlled.bridge.documents[0]!.openId!,
      title: "Model",
      holdings: {
        empty: false,
        unsaved: false,
        workshared: true,
        savedNotSynced: null,
        worksets: ["Mechanical"],
        elements: [
          {
            id: 17,
            category: "Pipes",
            name: "Supply",
            changedSinceSync: null,
            requesters: ["Alice", "Bob"],
          },
        ],
      },
    },
  ];
  const attachment = (pid: number, session: string) => ({
    session,
    pid,
    processStartUtcUnixMs: Date.parse(observed.process.processStartUtc),
    documentIdentity: "sdk-open-v1" as const,
    documents: [
      {
        session,
        openId: "exact-open",
        title: "Grant document",
        key: fixtureDocumentKey("grant-document"),
        // The same document open in two Revits: one key, one fence per incarnation.
        fence: fixtureFence({ incarnationId: session, openId: "exact-open" }),
        address: null,
        isActive: true,
        isFamilyDocument: false,
      },
    ],
  });
  const sources: PromiseMachineSources = {
    host: async () => {
      throw Error("host record unavailable");
    },
    peers: async () => [],
    sessions: async () => [observed, foreign, disconnected, controlled, holdingsUnknown, failed],
    documents: async () => new Promise(() => {}),
    holdings: async (process) => (process.pid === controlled.process.pid ? knownHoldings : null),
    attachments: async () => [
      attachment(observed.process.pid, "exact-bridge"),
      attachment(43, "foreign-bridge"),
    ],
    actions: async () => [],
    years: async () => [2025],
    share: {
      read: async () => {
        throw Error("share unavailable");
      },
    },
    update: {
      current: () => seed.observation.update,
      refresh: async () => seed.observation.update,
      automaticPending: () => false,
      apply: async () => seed.observation.update,
      setAutomatic: async () => seed.observation.update,
      announce: () => {},
    },
    targets: {
      subscribe: () => () => {},
      targets: () =>
        ["exact-bridge", "foreign-bridge"].map((session) => ({
          thread: "thread-1",
          title: "Review pipes",
          lifetime: {
            key: fixtureDocumentKey("grant-document"),
            fence: fixtureFence({ incarnationId: session, openId: "exact-open" }),
          },
        })),
    },
  };
  // Effect yields on setImmediate: fake only the clock and its timers.
  vi.useFakeTimers({
    now: Date.parse("2026-10-13T00:00:00Z"),
    toFake: ["setTimeout", "clearTimeout", "Date"],
  });
  const owner = machineOwner(sources);
  const refresh = owner.refresh();
  await vi.advanceTimersByTimeAsync(15_001);
  const machine = await refresh;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        at: machine.observedAtUtc,
        machine,
        sources: {},
        diagnostics: [],
        capabilities: [],
      }),
    ),
  );
  const result = await peFind.execute({ limit: 8 }, undefined);
  expect(result, JSON.stringify(result)).not.toHaveProperty("isError");
  const map = z.object({ machine: discoveryMachineSchema }).parse(result);
  expect(map).toMatchObject({ machine: discoveryMachine(machine) });
  for (const [index, session] of machine.revit.sessions!.entries()) {
    const phase = phaseOf(session.row);
    const facts = {
      year: session.row.year,
      name: null,
      pid: pidOf(session.row),
      phase,
      phaseTone: PHASE_TONE[phase],
      custody: custodyOf(session.row),
      dialog: false,
    };
    render(
      <>
        <SessionCard session={session} facts={facts} anchor={`card-${index}`} />
        <SessionRow session={session} facts={facts} anchor={`row-${index}`} />
      </>,
    );
  }
  expect(map.machine.revit.sessions![5]).toMatchObject({ row: failed, whose: "you" });
  expect(custodyOf(map.machine.revit.sessions![5]!.row)).toBe("controlled");
  expect(pidOf(map.machine.revit.sessions![5]!.row)).toBe(47);
  expect(within(document.querySelector('[data-key="card-5"]')!).getByText("failed")).toBeTruthy();
  expect(screen.queryByText("Review pipes")).toBeNull();
  expect(map.machine.revit.sessions![0]!.attachment!.documents![0]!.access).toEqual({
    kind: "read",
  });
  expect(screen.getAllByText(/documents unread: Error: documents:.*leg exceeded/)).toHaveLength(2);
  expect(screen.queryByText("no document open")).toBeNull();
  expect(screen.getAllByText("observed")).toHaveLength(3);
  expect(map.machine.revit.sessions![1]!.whose).toBe("you");
  expect(map.machine.revit.sessions![1]!.attachment!.documents![0]!.access).toEqual({
    kind: "read",
  });
  expect(executionRefusal(map.machine.revit.sessions![1]!.row)).toBe("Foreign runtime");
  expect(machineInventory(map.machine)).toMatchObject({
    sessions: { "foreign-bridge": { kind: "failed", message: "Foreign runtime" } },
  });
  expect(screen.getAllByText("Unavailable to this copy of Tools")).toHaveLength(2);
  expect(map.machine.revit.sessions![2]!.attachment).toBeNull();
  expect(map.machine.revit.sessions![3]!.documents![0]!.persistence).toBeNull();
  expect(screen.getByText("persistence unknown")).toBeTruthy();
  expect(map.machine.revit.sessions![3]!.holdings).toEqual(
    discoveryMachine(machine).revit.sessions![3]!.holdings,
  );
  expect(map.machine.revit.sessions![4]!.holdings).toBeNull();
  expect(map.machine.revit.sessions![4]!.documents).toBeNull();
  expect(
    within(document.querySelector('[data-key="card-4"]')!).getByText("documents unknown"),
  ).toBeTruthy();
  expect(
    machineInventory({
      ...machine,
      revit: {
        ...machine.revit,
        unclassifiedAttachments: [{ ...attachment(45, "unknown"), documents: null }],
      },
    }),
  ).toMatchObject({ sessions: { unknown: { kind: "checking" } } });
});
