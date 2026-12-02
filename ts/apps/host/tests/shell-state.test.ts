import { readingRequestSchema, shellActSchema } from "@pe/agent-contracts";
import { memoryLanding } from "@pe/runtime";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { servePeRoute } from "@pe/mcps/product-catalog";
import { createPeRoutes } from "../src/pe-routes.ts";
import {
  documentKeySchema,
  documentLineageEventSchema,
  placesFileSchema,
  type DocumentKey,
  type Place,
} from "@pe/agent-contracts";
import { applyShellTransfer } from "@pe/runtime/resource-stream";
import { setRuntimeTraceSink, type RuntimeTraceEvent } from "@pe/runtime/trace-port";
import { createShellState, type ShellState } from "../src/shell-state.ts";
import { openShellState } from "../src/places.ts";
import { stateTree } from "@pe/host-contracts/service-identity";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellTransfer } from "../../../packages/agent-contracts/src/shell-state.ts";

const fromKey = documentKeySchema.parse("project:unsaved:from");
const toKey = documentKeySchema.parse("project:file:to");
const fromFence = { incarnationId: "revit", openId: "open", keyEpoch: 0 };
const toFence = { ...fromFence, keyEpoch: 1 };
const lineage = documentLineageEventSchema.parse({
  lineageId: "save-1",
  seq: 1,
  incarnationId: "revit",
  kind: "save-as",
  fromKey,
  toKey,
  fromFence,
  toFence,
});
const owner = (persist = () => {}) =>
  createShellState({
    incarnation: 1,
    now: () => tab.at,
    initial: {
      places: { places: [] },
      lineage: {},
      selected: null,
      delivered: {},
      seen: {},
    },
    persist,
    admittedRoutes: () => [{ key: "plans", address: "/plans", place: {} }],
  });
const roster = (key = fromKey, events = [] as (typeof lineage)[]) => ({
  documents: [{ key, fence: key === fromKey ? fromFence : toFence }],
  sessions: { sessions: [] },
  lineage: events,
});
const native = (shell: ShellState) => ({ Inventory: shell.read().Inventory.basis });
const tab = {
  id: "94605661-b0f5-4b6c-9169-ade6c9a4e928",
  route: "space",
  document: null,
  work: null,
  fields: {},
  at: "2026-11-23T14:16:46.957Z",
};
const openRequest = (shell: ShellState, { id, at: _, ...place }: Place = tab) => ({
  kind: "open-place" as const,
  reads: {},
  ...shell.issuePlaceTicket(),
  requestId: id,
  destination: place,
});
const open = (shell: ShellState, place: Place = tab) => shell.act(openRequest(shell, place));
const patch = (on: DocumentKey | null, value: string) => ({
  kind: "patch-place" as const,
  reads: {},
  id: tab.id,
  on,
  basis: 0,
  patch: { mode: value },
  at: tab.at,
});
const places = (shell: ShellState) => {
  const frame = shell.read().Places;
  return placesFileSchema.parse(frame.outcome.kind === "success" && frame.outcome.value);
};

test("a failed Save As persist emits an abort without a lineage commit", async () => {
  const shell = owner(() => {
    throw Error("persist failed");
  });
  await shell.ingest(roster());
  const events: RuntimeTraceEvent[] = [];
  const stop = setRuntimeTraceSink((event) => events.push(event));
  try {
    await expect(
      shell.ingest(roster(toKey, [lineage]), async (_moves, install) => install()),
    ).rejects.toThrow("persist failed");
    expect(events.filter((event) => event.kind === "shell-lineage")).toMatchObject([
      { applying: true },
      { applying: false, outcome: { kind: "abort" } },
    ]);
  } finally {
    stop();
  }
});

test("Save As publishes the destination and fields in one commit, once", async () => {
  const events: RuntimeTraceEvent[] = [];
  const stopTrace = setRuntimeTraceSink((event) => events.push(event));
  try {
    const shell = owner();
    const frames: ShellTransfer[] = [];
    await shell.ingest(roster());
    const queued = native(shell);
    await shell.ingest({ ...roster(), sessions: { sessions: [{ openDocuments: [] }] } });
    shell.subscribe((frame) => frames.push(frame));
    expect(native(shell).Inventory).not.toEqual(queued.Inventory);
    const original = { ...tab, document: fromKey, fields: { mode: "top" } };
    expect(open(shell, original)).toMatchObject({ kind: "place-saved", place: original });
    const pre = native(shell);
    expect(
      shell.dispatch({ target: { key: fromKey, fence: fromFence }, reads: queued }, () => "sent"),
    ).toBe("sent");
    const before = frames.length;
    let dispatched = false;
    await expect(shell.ingest(roster(toKey, [lineage]))).rejects.toThrow("durable store move");
    expect(frames).toHaveLength(before);
    await expect(
      shell.ingest(roster(toKey, [lineage]), () => {
        throw Error("store refused");
      }),
    ).rejects.toThrow("store refused");
    expect(frames).toHaveLength(before);
    let answered: ReturnType<ShellState["answer"]> | undefined;
    await shell.ingest(roster(toKey, [lineage]), (_moves, finish) => {
      expect(shell.act(patch(fromKey, "north"))).toEqual({ kind: "held" });
      answered = shell.answer(patch(fromKey, "north"));
      expect(
        shell.dispatch({ target: { key: fromKey, fence: fromFence }, reads: native(shell) }, () => {
          dispatched = true;
        }),
      ).toEqual({ kind: "refused", reason: "stale-basis" });
      expect(frames).toHaveLength(before);
      finish();
      expect(frames).toHaveLength(before + 1);
      expect(frames.at(-1)?.frames.map(({ domain }) => domain)).toEqual(["Inventory", "Places"]);
      expect(places(shell).places).toEqual([{ ...original, document: toKey }]);
    });
    expect(
      shell.dispatch(
        { target: { key: fromKey, fence: fromFence }, reads: { Inventory: pre.Inventory } },
        () => {
          dispatched = true;
        },
      ),
    ).toEqual({ kind: "refused", reason: "stale-basis" });
    expect(dispatched).toBe(false);
    const edited = { ...original, document: toKey, fields: { mode: "north" } };
    expect(await answered).toMatchObject({ kind: "place-saved", place: edited });
    expect(frames).toHaveLength(before + 2);
    await shell.ingest(roster(toKey, [lineage]), () => {
      throw Error("An already applied lineageId must not re-enter the stores");
    });
    expect(places(shell).places).toEqual([edited]);
    const threadReads = { Threads: shell.read().Threads.basis };
    expect(shell.act({ kind: "select-thread", thread: null, reads: threadReads }).kind).toBe(
      "committed",
    );
    expect(shell.act({ kind: "select-thread", thread: "null", reads: threadReads })).toEqual({
      kind: "refused",
      reason: "missing",
    });
    expect(shell.act({ kind: "close-place", reads: {}, id: tab.id })).toMatchObject({
      kind: "place-closed",
    });
    expect(places(shell).places).toEqual([]);
    shell.project({
      rows: [
        {
          key: "receipt",
          revision: 4,
          group: "failed",
          verb: "failed",
          what: "Act",
          where: "",
          says: null,
          at: null,
          url: null,
          threadId: null,
          act: null,
          author: null,
          basis: null,
          target: null,
          delivery: "terminal",
        },
      ],
      directory: [],
      delivery: { tray: false, looking: [] },
    });
    const see = {
      kind: "see" as const,
      mark: "delivered" as const,
      reads: { Runs: shell.read().Runs.basis },
      items: [{ id: "receipt", revision: 4 }],
    };
    expect(shell.act(see).kind).toBe("committed");
    expect(shell.act({ ...see, reads: { Runs: shell.read().Runs.basis } })).toEqual({
      kind: "refused",
      reason: "stale-revision",
    });
    expect(shell.act({ ...see, mark: "seen", reads: { Runs: shell.read().Runs.basis } }).kind).toBe(
      "committed",
    );
    const trace = process.env.PE_SHELL_TRACE;
    if (trace) writeFileSync(trace, JSON.stringify(events));
  } finally {
    stopTrace();
  }
});

test("Save As persists its chain and the Place document across host restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe-admission-rekey-"));
  try {
    const root = stateTree(dir);
    const finalKey = documentKeySchema.parse("project:file:final");
    const finalFence = { ...toFence, keyEpoch: 2 };
    const second = documentLineageEventSchema.parse({
      ...lineage,
      lineageId: "save-2",
      seq: 2,
      fromKey: toKey,
      toKey: finalKey,
      fromFence: toFence,
      toFence: finalFence,
    });
    const past = openShellState(root);
    await past.ingest(roster());
    expect(open(past, { ...tab, document: fromKey, fields: { mode: "top" } }).kind).toBe(
      "place-saved",
    );
    const [original] = places(past).places;

    const shell = openShellState(root);
    const frames: ShellTransfer[] = [];
    shell.subscribe((frame) => frames.push(frame));
    const at = frames.length;
    await shell.ingest(roster(toKey, [lineage]), (moves, finish) => {
      expect(moves).toEqual([lineage]);
      expect(frames).toHaveLength(at);
      finish();
    });
    expect(frames.at(-1)?.frames.map(({ domain }) => domain)).toEqual(["Inventory", "Places"]);
    expect(shell.read().Inventory.outcome).toMatchObject({ value: { saveAs: [lineage] } });
    expect(places(shell).places).toEqual([{ ...original, document: toKey }]);

    const snapshot = {
      ...roster(),
      documents: [{ key: finalKey, fence: finalFence }],
      lineage: [lineage, second],
    };
    await shell.ingest(snapshot, (moves, finish) => {
      expect(moves).toEqual([second]);
      finish();
    });
    const cold = openShellState(root);
    await cold.ingest({ ...snapshot, lineage: [] });
    expect(cold.read().Inventory.outcome).toMatchObject({ value: { saveAs: [lineage, second] } });
    expect(places(cold).places).toEqual([{ ...original, document: finalKey }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a patch made before either Save As hop follows the document without undoing the rename", async () => {
  const shell = owner();
  const finalKey = documentKeySchema.parse("project:file:final");
  const finalFence = { ...toFence, keyEpoch: 2 };
  const second = documentLineageEventSchema.parse({
    ...lineage,
    lineageId: "save-2",
    seq: 2,
    fromKey: toKey,
    toKey: finalKey,
    fromFence: toFence,
    toFence: finalFence,
  });
  const original = { ...tab, document: fromKey, fields: { mode: "top" } };
  const frames: ShellTransfer[] = [];
  shell.subscribe((frame) => frames.push(frame));
  await shell.ingest(roster());
  expect(open(shell, original).kind).toBe("place-saved");
  const start = frames.length;

  await shell.ingest(roster(toKey, [lineage]), (_, finish) => finish());
  expect(shell.act(patch(fromKey, "north")).kind).toBe("place-saved");

  await shell.ingest(
    { ...roster(), documents: [{ key: finalKey, fence: finalFence }], lineage: [lineage, second] },
    (_, finish) => finish(),
  );
  expect(shell.act(patch(fromKey, "east")).kind).toBe("place-saved");
  const published = frames
    .slice(start)
    .flatMap(({ frames }) =>
      frames.flatMap((frame) =>
        frame.domain === "Places" && frame.outcome.kind === "success"
          ? placesFileSchema.parse(frame.outcome.value).places
          : [],
      ),
    );
  expect(published).toEqual([
    { ...original, document: toKey },
    { ...original, document: toKey, fields: { mode: "north" } },
    { ...original, document: finalKey, fields: { mode: "north" } },
    { ...original, document: finalKey, fields: { mode: "east" } },
  ]);

  await shell.ingest({
    ...roster(),
    documents: [
      { key: finalKey, fence: finalFence },
      { key: fromKey, fence: { ...fromFence, openId: "reopened" } },
    ],
  });
  expect(
    shell.act({ kind: "retarget-place", reads: {}, id: tab.id, document: fromKey, at: tab.at }),
  ).toMatchObject({ kind: "place-saved", place: { document: fromKey } });
});

test("a queued dispatch survives Revit samples and refuses a moved key or open lifetime", () => {
  const shell = owner();
  const sample = (
    changeRevision: number,
    isActive: boolean,
    document = roster().documents[0]!,
  ) => ({
    ...roster(),
    documents: [document],
    sessions: { sessions: [{ openDocuments: [{ ...document, changeRevision, isActive }] }] },
  });
  shell.ingest(sample(1, true));
  const queued = native(shell);
  const target = { key: fromKey, fence: fromFence };
  shell.ingest(sample(2, false));
  expect(shell.read().Inventory.basis).not.toEqual(queued.Inventory);
  expect(shell.read().Inventory.outcome).toMatchObject({
    value: {
      sessions: { sessions: [{ openDocuments: [{ changeRevision: 2, isActive: false }] }] },
    },
  });
  expect(shell.dispatch({ reads: { Inventory: queued.Inventory }, target }, () => "sent")).toBe(
    "sent",
  );

  shell.ingest(sample(2, false, { key: fromKey, fence: { ...fromFence, openId: "reopened" } }));
  expect(shell.dispatch({ reads: native(shell), target }, () => "sent")).toEqual({
    kind: "refused",
    reason: "stale-fence",
  });
  const beforeRekey = native(shell);
  shell.ingest(sample(3, true, { key: toKey, fence: toFence }));
  expect(shell.dispatch({ reads: beforeRekey, target }, () => "sent")).toEqual({
    kind: "refused",
    reason: "stale-basis",
  });
});

test("a lineage watermark without its incarnation cursor is a gap, not a skip", async () => {
  const shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [] },
      lineage: { [lineage.lineageId]: lineage.seq },
      selected: null,
      delivered: {},
      seen: {},
    },
    persist: () => {},
  });
  await expect(shell.ingest(roster(toKey, [lineage]))).rejects.toThrow(
    "Document lineage sequence gap or conflict in revit: expected 1, received 1",
  );
});

test("bootstrap and rollover are full, and a gap cannot install a cut", () => {
  const shell = owner();
  const transfers: ShellTransfer[] = [];
  shell.subscribe((value) => transfers.push(value));
  shell.update({ Machine: { kind: "success", value: "ready" } });
  shell.ingest(roster());
  const [full, machine, inventory] = transfers;
  const boot = applyShellTransfer(null, full!);
  expect(boot?.cut.Places).toEqual(shell.read().Places);
  expect(applyShellTransfer(boot, inventory!)).toBeNull();
  expect(applyShellTransfer(applyShellTransfer(boot, machine!), inventory!)?.cut).toEqual(
    shell.read(),
  );
  shell.ingest(roster(), undefined, true);
  expect(transfers.at(-1)?.kind).toBe("full");
  expect(applyShellTransfer(boot, transfers.at(-1)!)?.cut).toEqual(shell.read());
});

test("a fresh commit basis cannot authorize the wrong open lifetime", () => {
  const shell = owner();
  shell.ingest(roster());
  const send = () => "sent";
  expect(
    shell.dispatch({ reads: native(shell), target: { key: fromKey, fence: toFence } }, send),
  ).toEqual({ kind: "refused", reason: "stale-fence" });
  const fence = shell.captureDispatch({ key: fromKey, fence: fromFence });
  expect(fence.reads).toEqual(native(shell));
  // A native dispatch reads Inventory only, so a Place write between capture and send is unrelated.
  expect(open(shell).kind).toBe("place-saved");
  expect(shell.dispatch(fence, send)).toBe("sent");
});

test("a subscriber whose send throws is resynced from a full cut, never dropped", () => {
  const shell = owner();
  const frames: ShellTransfer[] = [];
  let fail = true;
  shell.subscribe((frame) => {
    if (frame.kind === "delta" && fail) {
      fail = false;
      throw Error("socket hiccup");
    }
    frames.push(frame);
  });
  shell.update({ Machine: { kind: "success", value: 25 } });
  expect(frames.at(-1)).toMatchObject({ kind: "full", sequence: 1 });
  expect(applyShellTransfer(null, frames.at(-1)!)?.cut).toEqual(shell.read());
  shell.update({ Machine: { kind: "success", value: 26 } });
  expect(frames.at(-1)).toMatchObject({ kind: "delta", sequence: 2 });
});

test("inventory moves invalidate derived readings and the prior census input stamp", () => {
  const shell = owner();
  shell.ingest(roster());
  const inputs = { Inventory: shell.read().Inventory.basis };
  const stale = {
    key: "machine:dialog",
    revision: 1,
    group: "waits" as const,
    verb: "machine",
    what: "Revit has a dialog",
    where: "",
    says: null,
    at: null,
    url: null,
    act: null,
    author: null,
    basis: null,
    target: null,
    threadId: null,
    delivery: "ask" as const,
  };
  shell.project({
    rows: [stale],
    directory: [],
    delivery: { tray: false, looking: [] },
    Machine: { kind: "success", value: { dialog: true } },
  });
  shell.ingest(roster(toKey));
  expect(shell.matches(inputs)).toBe(false);
  expect(shell.read().Machine.outcome).toMatchObject({ kind: "failure" });
  expect(shell.read().Runs.outcome).toMatchObject({ value: { rows: [] } });
});

test("Register seen cursor and selected conversation are host-owned", () => {
  const shell = owner();
  shell.project({
    directory: [
      {
        id: "thread",
        route: "chat",
        label: "Thread",
        context: "",
        state: "idle",
        revision: 0,
        url: "/chat?thread=thread",
        reason: null,
      },
    ],
    delivery: { tray: false, looking: [] },
    rows: [
      {
        key: "notice",
        revision: 1,
        group: "waits",
        verb: "held",
        what: "Work",
        where: "",
        says: null,
        at: null,
        url: null,
        act: null,
        author: null,
        basis: null,
        target: null,
        threadId: null,
        delivery: "ask",
      },
    ],
  });
  const attention = shell.read().Runs.basis;
  const ack = {
    kind: "see" as const,
    mark: "seen" as const,
    items: [{ id: "notice", revision: 1 }],
    reads: { Runs: attention },
  };
  expect(
    shell.act({
      kind: "select-thread",
      thread: "thread",
      reads: {
        Threads: shell.read().Threads.basis,
      },
    }).kind,
  ).toBe("committed");
  expect(shell.act(ack).kind).toBe("committed");
  expect(shell.act(ack)).toEqual({ kind: "refused", reason: "stale-basis" });
  expect(shell.read().Runs.outcome).toMatchObject({
    value: { seen: { notice: 1 } },
  });
  expect(shell.read().Threads.outcome).toMatchObject({ value: { selected: "thread" } });
});

test("the shell contract retires the independent notices Reading and notice snooze", () => {
  expect(readingRequestSchema.safeParse({ kind: "notices", as: "tray" }).success).toBe(false);
  expect(
    shellActSchema.safeParse({
      kind: "dispose-notice",
      disposition: "snooze",
      reads: {},
      items: [{ id: "receipt", revision: 1 }],
    }).success,
  ).toBe(false);
});

function placeEndpoint(shell: ShellState) {
  const app = createPeRoutes({
    shell,
    registrations: [],
    store: {
      getState: async () => null,
      ...memoryLanding(),
      moveState: async () => false,
      setState: async () => {},
    },
  });
  return (body: unknown) =>
    servePeRoute(
      new Request("http://host/pe/places", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      app.fetch,
    );
}

test("the HTTP door rejects old list replacements and returns the opened Place", async () => {
  const shell = owner();
  const put = placeEndpoint(shell);
  expect((await put({ places: [] })).status).toBe(400);
  const before = shell.read().Places.basis;
  const { hostStart: _, ...unstamped } = openRequest(shell);
  expect((await put(unstamped)).status).toBe(400);
  const expired = await put({ ...unstamped, hostStart: crypto.randomUUID() });
  expect(await expired.json()).toEqual({ kind: "refused", reason: "open-expired" });
  expect(places(shell).places).toEqual([]);
  const response = await put(openRequest(shell));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ kind: "place-saved", place: tab });
  expect(
    (
      await put({
        kind: "replace-tabs",
        reads: { Places: before },
        places: [],
      })
    ).status,
  ).toBe(400);
  expect(places(shell).places).toEqual([tab]);
});

test("the HTTP Place door validates fields before persisting opens and patches", async () => {
  const shell = owner();
  const put = placeEndpoint(shell);
  await shell.ingest(roster());
  const before = shell.read().Places.basis;

  const original = { ...tab, document: fromKey, fields: { mode: "top" } };
  const open = openRequest(shell, original);
  const invalid = await put({
    ...open,
    ...shell.issuePlaceTicket(),
    requestId: crypto.randomUUID(),
    destination: { ...open.destination, fields: { facing: "settings" } },
  });
  expect(invalid.status).toBe(200);
  expect(await invalid.json()).toMatchObject({ kind: "refused", reason: "invalid-place-link" });
  expect(shell.read().Places.basis).toEqual(before);
  expect(places(shell).places).toEqual([]);

  const saved = await put(open);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ kind: "place-saved", place: original });
  expect(places(shell).places).toEqual([original]);
  expect(await (await put(open)).json()).toMatchObject({ kind: "place-saved", place: original });

  const refused = await put({ ...patch(fromKey, "north"), patch: { thread: "elsewhere" } });
  expect(await refused.json()).toMatchObject({ kind: "refused", reason: "invalid-place-link" });
  expect(places(shell).places).toEqual([original]);
  const updated = await put(patch(fromKey, "north"));
  expect(await updated.json()).toMatchObject({ kind: "place-saved" });
  expect(places(shell).places).toEqual([{ ...original, fields: { mode: "north" } }]);
});
