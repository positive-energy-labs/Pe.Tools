import { documentKeySchema, type Machine, type MachineSession } from "@pe/host-contracts/agent";
import type { DocumentInfo, SessionShape } from "@pe/host-contracts/pe-revit-contract";
import type { ResourceObserver } from "../src/resource-adapters.ts";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { read } from "@pe/host-internal/reads/evaluator";
import { registeredReads } from "../src/reads/routes.ts";
import { unreadLeg } from "../src/update-reader.ts";
import { machineClock } from "../src/machine.ts";
import { fixture } from "./host-read-graph.test-support.ts";
import { feedEventOf } from "../src/feed.ts";

const AT = "2026-10-08T17:12:00.000Z";
const STARTED = "2026-10-08T14:10:00.000Z";
const REGISTRY = "C:\\Users\\demo\\AppData\\Local\\pe-revit";
const exe = (year: number) => `C:\\Program Files\\Autodesk\\Revit ${year}\\Revit.exe`;
const readLeg = { observedAtUtc: AT, attemptedAtUtc: AT, error: null };
const shape = (over: Partial<SessionShape>): SessionShape => ({
  payload: "installed",
  posture: "foreground",
  purpose: "interactive",
  quarantine: false,
  reload: "none",
  ...over,
});
const doc = (
  title: string,
  path: string,
  over: Partial<DocumentInfo> & { openId: string },
): DocumentInfo => ({
  changeRevision: null,
  fence: null,
  key: documentKeySchema.parse(`fixture:${over.openId}`),
  kind: null,
  centralFreshnessAtObservation: null,
  centralPath: null,
  isActive: false,
  isCloud: false,
  isDetached: false,
  isFamily: false,
  stamp: { saves: 0, isModified: false },
  source: null,
  hosts: null,
  isWorkshared: false,
  modelGuid: null,
  observedAtUtc: AT,
  path,
  persistence: "local",
  projectGuid: null,
  region: null,
  supportedActions: null,
  title,
  window: null,
  ...over,
});
const TOWER = doc("project-a Tower.rvt", "cld://US/{p-a}/{tower}project-a Tower.rvt", {
  openId: "2501-tower",
  isActive: true,
  isCloud: true,
  stamp: { saves: 0, isModified: true },
  isWorkshared: true,
  persistence: "cloud",
});
const SHELL = doc("project-a Shell.rvt", "C:\\Models\\project-a Shell.rvt", {
  openId: "2501-shell",
});

const CHECKOUT_HOT: MachineSession = {
  whose: "you",
  row: {
    case: "controlled-active",
    custody: "controlled",
    execution: { allowed: true, code: null, detail: null },
    id: "pe-app-25-main",
    year: 2025,
    detail: "",
    dialogs: null,
    observedAtUtc: AT,
    origin: "pe-revit session start",
    project: "Pe.App",
    worktree: "C:\\Users\\demo\\source\\repos\\Pe.Tools",
    shape: shape({ payload: "checkout", reload: "hot" }),
    process: { executable: exe(2025), pid: 2501, processStartUtc: STARTED },
    receipt: {
      payload: "checkout",
      buildStamp: "main@5470e8c3",
      generationId: "g-0042",
      generationRoot: `${REGISTRY}\\generations\\g-0042`,
      overridePath: null,
      receiptPath: `${REGISTRY}\\sessions\\pe-app-25-main.json`,
    },
    bridge: {
      bridge: "ready",
      phase: "ready",
      lineage: [],
      documents: [TOWER, SHELL],
      modal: null,
      privateBytes: null,
      queue: null,
      sessionDescriptor: null,
      unresponsive: false,
    },
  },
  attachment: {
    session: "bridge-2501",
    pid: 2501,
    processStartUtcUnixMs: Date.parse(STARTED),
    documentIdentity: "sdk-open-v1",
    documents: null,
  },
  documents: [TOWER, SHELL],
  holdings: null,
  holdingsLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
  documentsLeg: readLeg,
};

const BACKGROUND_BOOTING: MachineSession = {
  whose: "you",
  row: {
    case: "controlled-pending",
    execution: { allowed: true, code: null, detail: null },
    id: "pe-app-26-installed",
    year: 2026,
    detail: "Revit is inside its startup window.",
    observedAtUtc: AT,
    origin: "Pe.Tools Open",
    project: null,
    worktree: "",
    shape: shape({ posture: "background", quarantine: true }),
    receipt: {
      payload: "installed",
      generationRoot: `${REGISTRY}\\installed`,
      receiptPath: `${REGISTRY}\\sessions\\pe-app-26-installed.json`,
    },
    attempt: {
      attempt: "launched",
      custody: "controlled",
      bridge: { bridge: "missing-endpoint" },
      process: { executable: exe(2026), pid: 2603, processStartUtc: AT },
    },
  },
  attachment: null,
  documents: null,
  holdings: null,
  holdingsLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
  documentsLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
};

async function openYears(years: Machine["revit"]["years"], error: string | null) {
  const leg = unreadLeg();
  let machine: Machine = {
    observedAtUtc: "2026-11-19T00:00:00Z",
    host: null,
    revit: { years, sessions: [], unclassifiedAttachments: [] },
    update: {
      plan: null,
      receipt: null,
      requestId: null,
      admittedPlanId: null,
      planLeg: leg,
      receiptLeg: leg,
      lifecycle: { state: "idle" as const },
      showUpdateResult: false,
      automatic: false,
    },
    legs: { years: { ...leg, error } },
  };
  const listeners = new Set<() => void>();
  const stamp = machineClock();
  let clock = stamp(machine);
  const clocks = new Set<(clock: ReturnType<typeof stamp>) => void>();
  let machineObservations = 0;
  let sample = 0;
  let beforeRecents: (() => void) | undefined;
  const resourceObserver: ResourceObserver = (reading, publish) => {
    if (reading.kind === "machine") {
      machineObservations++;
      const send = () => publish({ kind: "snapshot", key: "machine", value: machine });
      listeners.add(send);
      send();
      return () => listeners.delete(send);
    }
    if (reading.kind === "sdk" && reading.read === "recents") {
      const change = beforeRecents;
      beforeRecents = undefined;
      change?.();
      publish({ kind: "snapshot", key: "recents", value: { result: { recents: [] } } });
    }
    return () => {};
  };
  const host = await fixture(false, {
    resourceObserver,
    machine: (stamped) => {
      clocks.add(stamped);
      stamped(clock);
      return () => clocks.delete(stamped);
    },
  });
  let last: { seq: number; deps: string[] } | undefined;
  return {
    async read(recipe = "open.documents") {
      const response = await host.request(
        new Request("http://host/pe/reads/value", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ read: recipe, args: { target: { kind: "host" } } }),
        }),
      );
      const body = await response.json();
      if (!response.ok) return { refused: body.problem, reason: body.message };
      last = body;
      return body;
    },
    observations: () => machineObservations,
    /** A reader's staleness (Seam 1): a fact after the held read's seq names a dep it holds. */
    async stale(held = last) {
      if (!held) throw Error("Nothing read yet");
      // One quiet burst lands its fact.
      await new Promise((resolve) => setTimeout(resolve, 120));
      return host.timelineLog.read(held.seq).entries.some(({ event }) => {
        const dep = feedEventOf(event)?.dep;
        return dep !== undefined && held.deps.includes(dep);
      });
    },
    onNextRecents(change: () => void) {
      beforeRecents = change;
    },
    pass(
      years: Machine["revit"]["years"],
      error: string | null,
      sessions = machine.revit.sessions,
      sessionsError: string | null = null,
    ) {
      const now = new Date(Date.UTC(2026, 10, 19, 0, 0, ++sample)).toISOString();
      machine = {
        ...machine,
        observedAtUtc: now,
        revit: { ...machine.revit, years, sessions },
        legs: {
          years: { ...leg, attemptedAtUtc: now, error },
          sessions: { ...leg, attemptedAtUtc: now, error: sessionsError },
        },
      };
      clock = stamp(machine);
      for (const notify of listeners) notify();
      for (const stamped of clocks) stamped(clock);
    },
    async close() {
      await host.close();
      expect(listeners.size).toBe(0);
    },
  };
}

test("an open tab re-reads when the installed-year check recovers", async () => {
  const open = await openYears(null, "years leg timed out");
  try {
    const first = await open.read();
    expect(first.value.machine.revit.years).toBeNull();

    open.pass([2025], null);
    expect(await open.stale()).toBe(true);
    const next = await open.read();
    expect(next.seq).toBeGreaterThan(first.seq);
    expect(next.value.machine.revit.years).toEqual([2025]);
  } finally {
    await open.close();
  }
});

test("Stop invalidates a ready row through a failed reading, removal, and a second launch", async () => {
  const open = await openYears([2026], null);
  const pending = BACKGROUND_BOOTING;
  const attached = CHECKOUT_HOT;
  if (pending.row.case !== "controlled-pending" || attached.row.case !== "controlled-active")
    throw Error("Expected pending and attached session fixtures");
  const first = {
    ...attached,
    row: { ...attached.row, id: pending.row.id, year: pending.row.year },
  };
  try {
    await open.read();
    open.pass([2026], null, [pending]);
    expect((await open.read()).value.machine.revit.sessions).toMatchObject([
      { row: { id: pending.row.id, case: "controlled-pending" } },
    ]);
    open.pass([2026], null, [first]);
    expect((await open.read()).value.machine.revit.sessions).toMatchObject([
      { row: { case: "controlled-active", process: first.row.process } },
    ]);

    // Stop can close the native bridge while the holdings query is in flight. A sampled
    // Ready row can still have the same PID and attachment when the failure lands.
    open.pass([2026], null, [
      {
        ...first,
        holdingsLeg: { ...first.holdingsLeg, error: "SDK bridge stopped answering" },
      },
    ]);
    expect(await open.stale()).toBe(true);
    expect((await open.read()).value.machine.revit.sessions).toMatchObject([
      { holdingsLeg: { error: "SDK bridge stopped answering" } },
    ]);

    open.pass([2026], null, []);
    expect(await open.stale()).toBe(true);
    expect((await open.read()).value.machine.revit.sessions).toEqual([]);

    if (pending.row.attempt.attempt !== "launched") throw Error("Expected a launched attempt");
    const pid = first.row.process.pid + 1;
    open.pass([2026], null, [
      {
        ...pending,
        row: {
          ...pending.row,
          attempt: { ...pending.row.attempt, process: { ...pending.row.attempt.process, pid } },
        },
      },
    ]);
    expect(await open.stale()).toBe(true);
    expect((await open.read()).value.machine.revit.sessions).toMatchObject([
      { row: { id: pending.row.id, case: "controlled-pending", attempt: { process: { pid } } } },
    ]);
  } finally {
    await open.close();
  }
});

test("a Stop read that races the disappearing Revit retries on the next Machine sample", async () => {
  const open = await openYears([2026], null);
  const pending = BACKGROUND_BOOTING;
  const attached = CHECKOUT_HOT;
  if (
    pending.row.case !== "controlled-pending" ||
    pending.row.attempt.attempt !== "launched" ||
    attached.row.case !== "controlled-active"
  )
    throw Error("Expected a launched attempt and an attached session");
  const id = pending.row.id;
  const first = { ...attached, row: { ...attached.row, id } };
  const nextPid = first.row.process.pid + 1;
  const second = {
    ...pending,
    row: {
      ...pending.row,
      attempt: {
        ...pending.row.attempt,
        process: { ...pending.row.attempt.process, pid: nextPid },
      },
    },
  };
  try {
    await open.read();
    open.pass([2026], null, [pending]);
    expect((await open.read()).value.machine.revit.sessions).toMatchObject([
      { row: { id, case: "controlled-pending" } },
    ]);
    open.pass([2026], null, [first]);
    const ready = await open.read();
    expect(ready.value.machine.revit.sessions).toMatchObject([
      { row: { id, case: "controlled-active", process: first.row.process } },
    ]);

    open.pass([2026], null, [first], "Session census temporarily unavailable");
    expect(await open.stale(ready)).toBe(true);
    // The recipe takes Machine first, then recents. Stop lands before Machine is validated: the
    // door re-reads and answers the Machine after the Stop.
    open.onNextRecents(() => open.pass([2026], null, []));
    expect(await open.read()).toMatchObject({ value: { machine: { revit: { sessions: [] } } } });
    // A Machine that moves under every attempt exhausts the door's retries, and it refuses.
    open.pass([2026], null, [first]);
    let races = 0;
    const race = () => {
      open.pass([2026], null, ++races % 2 ? [] : [first]);
      if (races < 3) open.onNextRecents(race);
    };
    open.onNextRecents(race);
    const raced = await open.read();
    expect(races).toBe(3);
    expect(raced).toMatchObject({
      refused: "read.refresh-needed",
      reason: "The machine input changed while this was being read.",
    });

    // The refusal waits on the Machine's next sample, whose `machine` fact wakes the reader.
    open.pass([2026], null, []);
    expect(await open.stale(ready)).toBe(true);
    const removed = await open.read();
    expect(removed).toMatchObject({ value: { machine: { revit: { sessions: [] } } } });

    open.pass([2026], null, [second]);
    expect(await open.stale()).toBe(true);
    expect(await open.read()).toMatchObject({
      value: {
        machine: {
          revit: {
            sessions: [
              { row: { id, case: "controlled-pending", attempt: { process: { pid: nextPid } } } },
            ],
          },
        },
      },
    });
  } finally {
    await open.close();
  }
});

test("the shared Open and Sessions read follows a start through attachment or removal", async () => {
  const open = await openYears([2026], null);
  const pending = BACKGROUND_BOOTING;
  const attached = CHECKOUT_HOT;
  if (pending.row.case !== "controlled-pending" || attached.row.case !== "controlled-active")
    throw Error("Expected pending and attached session fixtures");
  const ready = {
    ...attached,
    row: { ...attached.row, id: pending.row.id, year: pending.row.year },
  };
  try {
    const initial = await open.read();
    expect(initial.value.machine.revit.sessions).toEqual([]);

    open.pass([2026], null, [pending]);
    expect(await open.stale()).toBe(true);
    const starting = await open.read();
    expect(starting.value.machine.revit.sessions).toMatchObject([
      { row: { id: pending.row.id, case: "controlled-pending" } },
    ]);

    open.pass([2026], null, [
      { ...pending, row: { ...pending.row, observedAtUtc: "2026-11-19T01:00:00Z" } },
    ]);
    expect(await open.stale()).toBe(false);

    open.pass([2026], null, [ready]);
    expect(await open.stale()).toBe(true);
    const afterAttach = await open.read();
    expect(afterAttach.value.machine.revit.sessions).toMatchObject([
      { row: { id: pending.row.id, case: "controlled-active" } },
    ]);

    open.pass([2026], null, [pending]);
    await open.read();
    open.pass([2026], null, [
      {
        ...pending,
        row: {
          ...pending.row,
          case: "failed-receipt",
          failure: {
            source: "journal",
            custody: "controlled",
            event: "failed",
            journalFile: "launch.jsonl",
            message: "Startup failed.",
            process: ready.row.process,
          },
        },
      },
    ]);
    expect(await open.stale()).toBe(true);
    const afterFailure = await open.read();
    expect(afterFailure.value.machine.revit.sessions).toMatchObject([
      { row: { id: pending.row.id, case: "failed-receipt" } },
    ]);

    open.pass([2026], null, [pending]);
    await open.read();
    open.pass([2026], null, []);
    expect(await open.stale()).toBe(true);
    const afterCancel = await open.read();
    expect(afterCancel.value.machine.revit.sessions).toEqual([]);
  } finally {
    await open.close();
  }
});

test("a read without the Open recipe never starts a machine observation", async () => {
  const unrelated = read("test.unrelated-publication", {
    input: z.object({ target: z.unknown() }),
    output: z.unknown(),
    run: () => ({ machine: { revit: { years: [2025] }, legs: {} } }),
  });
  const unregister = registeredReads.register({ unrelated });
  const open = await openYears([2025], null);
  try {
    await open.read(unrelated.name);
    expect(open.observations()).toBe(0);
    open.pass([2026], null);
    expect(await open.stale()).toBe(false);
  } finally {
    unregister();
    await open.close();
  }
});

test("Open ignores sampling changes but invalidates on changed years or check status", async () => {
  const open = await openYears([2025], null);
  try {
    await open.read();
    open.pass([2025], null);
    expect(await open.stale()).toBe(false);

    open.pass([2025], "check failed");
    expect(await open.stale()).toBe(true);
    await open.read();
    open.pass([2025], "retry failed with a different error");
    expect(await open.stale()).toBe(false);

    open.pass([2025], null);
    expect(await open.stale()).toBe(true);
    await open.read();

    open.pass([2026], null);
    expect(await open.stale()).toBe(true);
  } finally {
    await open.close();
  }
});
