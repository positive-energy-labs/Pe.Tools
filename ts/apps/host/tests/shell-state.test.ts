import { canonicalPlace, readingRequestSchema, shellActSchema } from "@pe/agent-contracts";
import { memoryLanding } from "@pe/runtime";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { servePeRoute } from "@pe/mcps/product-catalog";
import { createPeRoutes } from "../src/pe-routes.ts";
import {
  documentKeySchema,
  documentLineageEventSchema,
  placesFileSchema,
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
    initial: {
      places: { places: [], fields: {} },
      lineage: {},
      selected: null,
      delivered: {},
      seen: {},
    },
    persist,
    admittedRoutes: () => [{ key: "plans", address: "/plans" }],
  });
const roster = (key = fromKey, events = [] as (typeof lineage)[]) => ({
  documents: [{ key, fence: key === fromKey ? fromFence : toFence }],
  sessions: { sessions: [] },
  lineage: events,
});
const reads = (shell: ShellState) => ({
  Inventory: shell.read().Inventory.basis,
  Places: shell.read().Places.basis,
});
const native = (shell: ShellState) => ({ Inventory: shell.read().Inventory.basis });
const tab = {
  id: "94605661-b0f5-4b6c-9169-ade6c9a4e928",
  route: "plans",
  link: "/plans",
  at: "2026-11-23T14:16:46.957Z",
};
const enroll = (shell: ShellState, place = tab) =>
  shell.act({ kind: "enroll-place", reads: {}, place, mode: "reuse" });
const retarget = (shell: ShellState, prior: typeof tab, link: string) =>
  shell.act({ kind: "retarget-place", reads: {}, prior, link, at: prior.at });
const closePlace = (shell: ShellState, prior: typeof tab) =>
  shell.act({ kind: "close-place", reads: {}, prior });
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
    const queued = reads(shell);
    await shell.ingest({ ...roster(), sessions: { sessions: [{ openDocuments: [] }] } });
    shell.subscribe((frame) => frames.push(frame));
    expect(reads(shell).Inventory).not.toEqual(queued.Inventory);
    expect(
      shell.act({
        kind: "write-fields",
        key: fromKey,
        expected: 0,
        reads: queued,
        fields: { note: "parked" },
      }).kind,
    ).toBe("committed");
    // A parked write on the not-yet-open destination merges with the moved source (moveFields).
    expect(
      shell.act({
        kind: "write-fields",
        key: toKey,
        park: true,
        expected: 0,
        reads: reads(shell),
        fields: { other: "kept" },
      }).kind,
    ).toBe("committed");
    const pre = reads(shell);
    expect(
      shell.dispatch(
        { target: { key: fromKey, fence: fromFence }, reads: { Inventory: pre.Inventory } },
        () => "sent",
      ),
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
    await shell.ingest(roster(toKey, [lineage]), (_moves, finish) => {
      // Inside the window every act and dispatch on a current read is refused.
      expect(enroll(shell)).toEqual({ kind: "refused", reason: "stale-basis" });
      expect(
        shell.dispatch({ target: { key: fromKey, fence: fromFence }, reads: native(shell) }, () => {
          dispatched = true;
        }),
      ).toEqual({ kind: "refused", reason: "stale-basis" });
      expect(
        shell.act({
          kind: "write-fields",
          key: toKey,
          expected: 0,
          reads: reads(shell),
          fields: { note: "early" },
        }),
      ).toEqual({ kind: "refused", reason: "closed" });
      finish();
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
    expect(frames).toHaveLength(before + 1);
    expect(frames.at(-1)?.frames.map((frame) => frame.domain)).toEqual(["Inventory", "Places"]);
    expect(places(shell).fields).toEqual({
      [toKey]: { revision: 2, value: { note: "parked", other: "kept" } },
    });
    expect(
      shell.act({
        kind: "write-fields",
        key: fromKey,
        expected: 1,
        reads: { ...reads(shell), Inventory: pre.Inventory },
        fields: {},
      }),
    ).toEqual({ kind: "refused", reason: "stale-basis" });
    expect(
      shell.act({
        kind: "write-fields",
        key: toKey,
        expected: 2,
        reads: reads(shell),
        fields: { note: "updated" },
      }).kind,
    ).toBe("committed");
    await shell.ingest(roster(toKey, [lineage]), () => {
      throw Error("An already applied lineageId must not re-enter the stores");
    });
    expect(places(shell).fields[toKey]).toEqual({ revision: 3, value: { note: "updated" } });
    expect(
      shell.act({
        kind: "write-fields",
        key: fromKey,
        park: true,
        expected: 0,
        reads: reads(shell),
        fields: {},
      }).kind,
    ).toBe("committed");
    const threadReads = { Threads: shell.read().Threads.basis };
    expect(shell.act({ kind: "select-thread", thread: null, reads: threadReads }).kind).toBe(
      "committed",
    );
    expect(shell.act({ kind: "select-thread", thread: "null", reads: threadReads })).toEqual({
      kind: "refused",
      reason: "missing",
    });
    expect(enroll(shell)).toMatchObject({ kind: "place-saved", place: tab });
    const otherId = "94605661-b0f5-4b6c-9169-ade6c9a4e929";
    expect(enroll(shell, { ...tab, id: otherId })).toMatchObject({
      kind: "place-saved",
      place: tab,
    });
    const other = { ...tab, id: otherId, link: "/plans?view=other" };
    expect(enroll(shell, other)).toMatchObject({ kind: "place-saved", place: other });
    const edited = { ...tab, link: "/plans?view=edited" };
    expect(retarget(shell, tab, edited.link)).toMatchObject({ kind: "place-saved", place: edited });
    expect(retarget(shell, tab, edited.link)).toMatchObject({ kind: "place-saved", place: edited });
    expect(retarget(shell, tab, other.link)).toEqual({ kind: "refused", reason: "stale-basis" });
    expect(closePlace(shell, tab)).toEqual({ kind: "refused", reason: "stale-basis" });
    expect(closePlace(shell, edited)).toMatchObject({ kind: "place-closed", next: other });
    expect(closePlace(shell, other)).toMatchObject({ kind: "place-closed", next: null });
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

test("Save As persists its chain and merges parked writes in the same cut across host restarts", async () => {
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
    await past.ingest({
      ...roster(),
      documents: [
        { key: fromKey, fence: fromFence },
        { key: toKey, fence: { ...toFence, openId: "past" } },
      ],
    });
    const write = (
      key: typeof fromKey,
      expected: number,
      fields: Record<string, string>,
      wrote?: string[],
    ) =>
      expect(
        past.act({ kind: "write-fields", reads: reads(past), key, expected, fields, wrote }).kind,
      ).toBe("committed");
    write(fromKey, 0, { plan: "same", focus: "old" });
    write(toKey, 0, { plan: "intermediate", focus: "newest", other: "kept" });
    write(fromKey, 1, { plan: "same", focus: "old" }, ["plan"]);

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
    expect(places(shell).fields).toEqual({
      [toKey]: { revision: 2, value: { plan: "same", focus: "newest", other: "kept" } },
    });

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
    expect(places(cold).fields).toEqual({
      [finalKey]: { revision: 2, value: { plan: "same", focus: "newest", other: "kept" } },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Place edit replaying its old URL cannot undo either Save As hop", async () => {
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
  const tab = {
    id: "94605661-b0f5-4b6c-9169-ade6c9a4e928",
    route: "plans",
    link: "",
    at: "2026-11-23T14:16:46.957Z",
  };
  const link = (key: string, plan: string) =>
    `/plans?view=${encodeURIComponent(JSON.stringify(plan))}&target=${encodeURIComponent(key)}`;
  const write = (key: typeof fromKey, plan: string) =>
    retarget(shell, places(shell).places[0]!, link(key, plan));
  const frames: ShellTransfer[] = [];
  shell.subscribe((frame) => frames.push(frame));
  await shell.ingest(roster());
  expect(enroll(shell, { ...tab, link: link(fromKey, "main") }).kind).toBe("place-saved");
  const start = frames.length;

  await shell.ingest(roster(toKey, [lineage]), (_, finish) => finish());
  expect(places(shell).places).toEqual([{ ...tab, link: link(toKey, "main") }]);
  expect(write(fromKey, "level-2").kind).toBe("place-saved");
  expect(places(shell).places).toEqual([{ ...tab, link: link(toKey, "level-2") }]);

  await shell.ingest(
    { ...roster(), documents: [{ key: finalKey, fence: finalFence }], lineage: [lineage, second] },
    (_, finish) => finish(),
  );
  expect(write(fromKey, "level-3").kind).toBe("place-saved");
  const published = frames
    .slice(start)
    .flatMap(({ frames }) =>
      frames.flatMap((frame) =>
        frame.domain === "Places" && frame.outcome.kind === "success"
          ? placesFileSchema.parse(frame.outcome.value).places.map(({ link }) => link)
          : [],
      ),
    );
  expect(published).toEqual([
    link(toKey, "main"),
    link(toKey, "level-2"),
    link(finalKey, "level-2"),
    link(finalKey, "level-3"),
  ]);

  // A genuinely reopened source can still be picked under its new lifetime.
  await shell.ingest({
    ...roster(),
    documents: [
      { key: finalKey, fence: finalFence },
      { key: fromKey, fence: { ...fromFence, openId: "reopened" } },
    ],
  });
  expect(write(fromKey, "reopened").kind).toBe("place-saved");
  expect(places(shell).places).toEqual([{ ...tab, link: link(fromKey, "reopened") }]);
});

test("exact admission preserves unrelated churn, refuses moved bases and stale field revisions", () => {
  const shell = owner();
  shell.ingest(roster());
  const request = {
    kind: "write-fields" as const,
    key: fromKey,
    expected: 0,
    fields: { mode: "show" },
    reads: reads(shell),
  };
  shell.update({ Machine: { kind: "success", value: { year: 25 } } });
  expect(shell.act({ ...request, reads: { Inventory: request.reads.Inventory } })).toEqual({
    kind: "refused",
    reason: "read-set",
  });
  expect(
    shell.act({ ...request, reads: { ...request.reads, Machine: shell.read().Machine.basis } }),
  ).toEqual({ kind: "refused", reason: "read-set" });
  expect(shell.act(request).kind).toBe("committed");
  expect(shell.act(request)).toEqual({ kind: "refused", reason: "stale-basis" });
  expect(shell.act({ ...request, reads: reads(shell) })).toEqual({
    kind: "refused",
    reason: "stale-revision",
  });
});

test("a queued act survives Revit samples and refuses a moved key or open lifetime", () => {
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
  const queued = reads(shell);
  const write = { kind: "write-fields" as const, key: fromKey, fields: { mode: "show" } };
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
  expect(shell.act({ ...write, expected: 0, reads: queued }).kind).toBe("committed");

  const beforeReopen = reads(shell);
  shell.ingest(sample(2, false, { key: fromKey, fence: { ...fromFence, openId: "reopened" } }));
  expect(shell.dispatch({ reads: native(shell), target }, () => "sent")).toEqual({
    kind: "refused",
    reason: "stale-fence",
  });
  expect(shell.act({ ...write, expected: 1, reads: beforeReopen })).toEqual({
    kind: "refused",
    reason: "stale-basis",
  });
  const beforeRekey = reads(shell);
  shell.ingest(sample(3, true, { key: toKey, fence: toFence }));
  expect(shell.act({ ...write, expected: 1, reads: beforeRekey })).toEqual({
    kind: "refused",
    reason: "stale-basis",
  });
});

test("a lineage watermark without its incarnation cursor is a gap, not a skip", async () => {
  const shell = createShellState({
    incarnation: 1,
    initial: {
      places: { places: [], fields: {} },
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
  // A native dispatch reads Inventory only, so a tab write between capture and send is unrelated.
  expect(enroll(shell).kind).toBe("place-saved");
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

test("the HTTP door rejects old list replacements and returns the enrolled Place", async () => {
  const shell = owner();
  const put = placeEndpoint(shell);
  expect((await put({ places: [] })).status).toBe(400);
  const before = shell.read().Places.basis;
  const response = await put({ kind: "enroll-place", reads: {}, place: tab, mode: "reuse" });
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

test("the HTTP Place door canonicalizes enrollments and retargets before persisting", async () => {
  const shell = owner();
  const put = placeEndpoint(shell);
  const link = "/plans?view=%22Level+2%22&target=project%3Afile%3Ato";
  const windowSearch = "shell=tray&desk=whole&facing=settings";
  const canonical = { ...tab, link };
  const enroll = (link: string) =>
    put({ kind: "enroll-place", reads: {}, place: { ...tab, link }, mode: "reuse" });
  const before = shell.read().Places.basis;

  for (const invalid of ["/elsewhere", "/plans?thread=elsewhere", "http://["]) {
    const expected = canonicalPlace(tab.route, invalid, "/plans");
    const response = await enroll(invalid);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      kind: "refused",
      reason: "invalid-place-link",
      error: expected.ok ? undefined : expected.error,
    });
  }
  expect(shell.read().Places.basis).toEqual(before);
  expect(places(shell).places).toEqual([]);

  const saved = await enroll(`${link}&${windowSearch}`);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ kind: "place-saved", place: canonical });
  expect(places(shell).places).toEqual([canonical]);
  expect(await (await enroll(link)).json()).toMatchObject({
    kind: "place-saved",
    place: canonical,
  });

  const retarget = (link: string) =>
    put({ kind: "retarget-place", reads: {}, prior: canonical, link, at: tab.at });
  const refused = await retarget("/plans?thread=elsewhere");
  expect(await refused.json()).toEqual({
    kind: "refused",
    reason: "invalid-place-link",
    error: "a plans tab link carries no 'thread'",
  });
  const updated = await retarget(`/plans?view=%22Level+3%22&${windowSearch}`);
  expect(await updated.json()).toMatchObject({ kind: "place-saved" });
  expect(places(shell).places).toEqual([{ ...tab, link: "/plans?view=%22Level+3%22" }]);
});
