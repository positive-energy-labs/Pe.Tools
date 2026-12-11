import { bindFile } from "@pe/host-contracts/agent";
import { documentKeySchema } from "@pe/host-contracts/agent";
// @vitest-environment jsdom
import { feedDep } from "@pe/host-contracts/agent";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { expect, test, vi } from "vite-plus/test";
import {
  applyPatches,
  bindWork,
  workKey,
  type RouteStatePatch,
  type StepRef,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { sheetCells as productSheetCells } from "@pe/host-contracts/agent/product";
import type { SheetBinding, SheetSlot } from "@pe/host-contracts/agent/slots";
import { fansDocumentSchema, fansRouteState } from "@pe/fans-contract/fans";
import {
  product as roomsProduct,
  ROOM_FIELDS,
  regionCode,
  roomsWork,
} from "@pe/rooms-contract/product";
import { fakeFeed } from "./feed.test-support";
import { Sheet } from "./sheet";
import { homeHandle } from "./sheet-model";
import { workCellAt } from "./cell-handle";
import { useWork, type WorkOutcome } from "./use-work";
import { useWorkTimeline } from "./use-timeline";
import { TimelineButtons } from "./situation-band";

/** The host's stateless answer around `value` (Seam 1). */
const answer = (value: unknown) => ({
  value,
  seq: 0,
  deps: [],
  ranOn: { kind: "fixture", name: "web" },
  evaluation: "fixture",
});

const json = (value: unknown, status = 200) => Response.json(value, { status });

/** In-memory host harness exercising real patch application, revision fences, feed facts, and work.history. */
function makeWorkHarness<TDoc>(
  route: string,
  stateContract: { schema: import("zod").ZodType<TDoc> },
  initialDoc: TDoc,
) {
  const feed = fakeFeed();
  const key = bindWork(route, documentKeySchema.parse("test-doc"));
  const address = workKey(key);
  let doc: TDoc = structuredClone(initialDoc);
  let revision = 1;
  let seq = 10;
  const past: { doc: TDoc; label: string }[] = [];
  const future: { doc: TDoc; label: string }[] = [];
  const calls: { id: string; body: any }[] = [];

  const stepRef = (direction: "undo" | "redo"): StepRef | null => {
    const stack = direction === "undo" ? past : future;
    return stack.length ? { work: key, revision, label: stack.at(-1)!.label } : null;
  };

  const client = {
    async response(id: string, input: { query?: unknown; body?: any }) {
      calls.push({ id, body: input.body });
      if (id === "work.get") return json({ doc, revision, seq });
      if (id === "reads.value")
        return json(
          answer({
            rows: [],
            undo: stepRef("undo"),
            redo: stepRef("redo"),
            refusal: {
              undo: past.length ? null : "Nothing to undo",
              redo: future.length ? null : "Nothing to redo",
            },
          }),
        );
      if (id === "work.apply") {
        const { expectedRevision, patches, label, kind } = input.body as {
          expectedRevision: number;
          patches: RouteStatePatch[];
          label?: string;
          kind?: "apply" | "restore";
        };
        if (expectedRevision !== revision) {
          return json({
            ok: false,
            kind: "refused",
            error: `the document moved to r${revision}`,
            hint: "re-read before patching.",
            code: "stale_revision",
            revision,
          });
        }
        const applied = applyPatches(
          stateContract as never,
          { version: 1, revision, doc },
          "human",
          patches,
          expectedRevision,
          false,
          kind === "restore",
        );
        if (!applied.ok) return json({ error: { details: applied } }, 409);
        past.push({ doc: structuredClone(doc), label: label ?? "edit" });
        future.length = 0;
        doc = applied.envelope.doc as TDoc;
        revision += 1;
        seq += 1;
        return json({ ok: true, revision, doc });
      }
      if (id === "work.history") {
        const { direction } = input.body as { direction: "undo" | "redo" };
        const [from, to] = direction === "undo" ? [past, future] : [future, past];
        const entry = from.pop();
        if (!entry) return json({ ok: false, error: `Nothing to ${direction}` }, 409);
        to.push({ doc: structuredClone(doc), label: entry.label });
        doc = structuredClone(entry.doc);
        revision += 1;
        seq += 1;
        feed.source.fact(seq, { kind: "work", key: address, revision, dep: feedDep.work(address) });
        return json({ ok: true, revision, doc });
      }
      throw Error(`unexpected route ${id}`);
    },
  };

  /** Simulate Pea editing the same Work on the host and publishing the /feed fact. */
  const peaEdit = (patches: RouteStatePatch[], label = "Pea edit", broadcast = true) => {
    const applied = applyPatches(
      stateContract as never,
      { version: 1, revision, doc },
      "pea",
      patches,
      revision,
      true,
      true,
    );
    if (!applied.ok) throw Error(`Pea patch failed: ${JSON.stringify(applied)}`);
    past.push({ doc: structuredClone(doc), label });
    future.length = 0;
    doc = applied.envelope.doc as TDoc;
    revision += 1;
    seq += 1;
    if (broadcast)
      feed.source.fact(seq, { kind: "work", key: address, revision, dep: feedDep.work(address) });
  };

  return {
    feed,
    key,
    calls,
    peaEdit,
    getDoc: () => doc,
    getRevision: () => revision,
    ports: { feed: feed.feed, client: client as never },
  };
}

const roomLabels = productSheetCells(roomsProduct);
const roomsSlot: SheetSlot = {
  draft: true,
  bindings: Object.fromEntries(
    ROOM_FIELDS.map((name): [string, SheetBinding] => [
      name,
      {
        ...roomLabels[name],
        per: "subject",
        model: () => ({ value: null }),
      },
    ]),
  ),
};

test("rooms: Human + Pea co-edit over /feed, stale expectedRevision refusal, shared undo and raw restore", async () => {
  const harness = makeWorkHarness("rooms", roomsWork, roomsWork.schema.parse({}));
  const r1 = regionCode("room-101");
  const r2 = regionCode("room-102");
  const outcomes: WorkOutcome[] = [];

  const hook = renderHook(() => {
    const work = useWork(
      { target: documentKeySchema.parse("test-doc") },
      { route: "rooms", schema: roomsWork.schema },
      harness.ports,
    );
    const timeline = useWorkTimeline({
      works: work.key ? [work.key] : [],
      route: "rooms",
      work,
      feed: harness.feed.feed,
      client: harness.ports.client,
    });
    return { work, timeline };
  });

  await waitFor(() => expect(harness.feed.sources).toHaveLength(1));
  act(() => harness.feed.source.ping(10));
  await waitFor(() => expect(hook.result.current.work.loading).toBe(false));

  // 1. Human stages a room name through the plain cell handle.
  await act(async () => {
    const cell = workCellAt(hook.result.current.work, ["name", r1], {
      onOutcome: (o) => outcomes.push(o),
    });
    const err = await cell.stage("Living Room", { label: "Name room-101" });
    expect(err).toBeNull();
  });
  expect(hook.result.current.work.revision).toBe(2);
  expect(hook.result.current.work.doc?.name[r1]?.edit?.value).toBe("Living Room");

  // 2. Pea edits room-102 on the host and publishes a /feed work fact.
  act(() => {
    harness.peaEdit(
      [{ path: ["name", r2, "edit"], value: { value: "Kitchen", by: "pea" } }],
      "Pea named room-102",
    );
  });
  await waitFor(() => expect(hook.result.current.work.revision).toBe(3));
  expect(hook.result.current.work.doc?.name[r1]?.edit?.value).toBe("Living Room");
  expect(hook.result.current.work.doc?.name[r2]?.edit?.value).toBe("Kitchen");

  // Render the plain <Sheet> over useWork() and verify both Human and Pea cells appear.
  const view = render(
    <Sheet
      slot={roomsSlot}
      work={hook.result.current.work}
      rows={[r1, r2]}
      onWorkOutcome={(o) => outcomes.push(o)}
    />,
  );
  expect(
    view.container.querySelector(`[data-sheet-address="name:${r1}"]`)?.getAttribute("data-source"),
  ).toBe("work");
  expect(
    view.container.querySelector(`[data-sheet-address="name:${r2}"]`)?.getAttribute("data-source"),
  ).toBe("work");
  view.unmount();

  // 3. Stale expectedRevision refusal: Pea advances to r4 without notifying this tab yet.
  harness.peaEdit(
    [{ path: ["name", r1, "edit"], value: { value: "Great Room", by: "pea" } }],
    "Pea renamed room-101",
    false,
  );
  let staleRefusal: { code: string; message: string } | null = null;
  await act(async () => {
    const cell = workCellAt(hook.result.current.work, ["name", r1], {
      onOutcome: (o) => outcomes.push(o),
    });
    staleRefusal = await cell.stage("Stale Attempt", { label: "Stale edit" });
  });
  expect(staleRefusal).toMatchObject({ code: "stale_revision" });
  expect(outcomes.at(-1)).toMatchObject({ ok: false, stale: true });
  // useWork automatically re-reads the current revision (r4) after a stale refusal.
  await waitFor(() => expect(hook.result.current.work.revision).toBe(4));
  expect(hook.result.current.work.doc?.name[r1]?.edit?.value).toBe("Great Room");

  // 4. Shared undo via work.history reverts r4 -> r3 ("Living Room") and redo brings back "Great Room".
  const buttons = render(<TimelineButtons owner={hook.result.current.timeline.owner} />);
  await act(async () => {
    const err = await hook.result.current.timeline.step("undo");
    expect(err).toBeNull();
  });
  await waitFor(() =>
    expect(hook.result.current.work.doc?.name[r1]?.edit?.value).toBe("Living Room"),
  );
  await act(async () => {
    const err = await hook.result.current.timeline.step("redo");
    expect(err).toBeNull();
  });
  await waitFor(() =>
    expect(hook.result.current.work.doc?.name[r1]?.edit?.value).toBe("Great Room"),
  );
  buttons.unmount();

  // 5. Raw restore sends work.apply with kind: "restore".
  await act(async () => {
    const res = await hook.result.current.work.restore(
      [{ path: ["name", r1, "edit"], value: { value: "Restored Room", by: "human" } }],
      { label: "Restore recorded Rooms Work" },
    );
    expect(res.ok).toBe(true);
  });
  const lastApply = [...harness.calls].reverse().find((call) => call.id === "work.apply");
  expect(lastApply?.body).toMatchObject({ kind: "restore", label: "Restore recorded Rooms Work" });
  expect(hook.result.current.work.doc?.name[r1]?.edit?.value).toBe("Restored Room");
});

test("fans: Human + Pea co-edit and shared undo over /feed + work.history", async () => {
  const harness = makeWorkHarness("fans", fansRouteState, fansDocumentSchema.parse({}));
  const hook = renderHook(() =>
    useWork(
      { target: documentKeySchema.parse("test-doc") },
      { route: "fans", schema: fansDocumentSchema },
      harness.ports,
    ),
  );
  await waitFor(() => expect(harness.feed.sources).toHaveLength(1));
  act(() => harness.feed.source.ping(10));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));

  // Human stages a fan writeIntent.
  await act(async () => {
    const res = await hook.result.current.apply(
      [{ path: ["writeIntent", "edit"], value: { value: { walk: { unitId: 42, portIndex: 0 } } } }],
      { label: "Select fan 42" },
    );
    expect(res).toEqual({ ok: true, revision: 2 });
  });

  // Pea updates the same fans Work via /feed.
  act(() => {
    harness.peaEdit(
      [
        {
          path: ["writeIntent", "edit"],
          value: { value: { walk: { unitId: 99, portIndex: 1 } }, by: "pea" },
        },
      ],
      "Pea picked fan 99",
    );
  });
  await waitFor(() => expect(hook.result.current.revision).toBe(3));
  expect(hook.result.current.doc?.writeIntent.edit?.value?.walk).toEqual({
    unitId: 99,
    portIndex: 1,
  });

  // Undo steps back through work.history to Human's fan 42.
  await act(async () => {
    const res = await hook.result.current.undo();
    expect(res).toEqual({ ok: true, revision: 4 });
  });
  expect(hook.result.current.doc?.writeIntent.edit?.value?.walk).toEqual({
    unitId: 42,
    portIndex: 0,
  });
});

test("settings: useWorkTimeline reads home_write undo steps and steps via work.history", async () => {
  const feed = fakeFeed();
  const settingsKey = bindFile({ home: "user", path: "Settings/fans.json" });
  const homeStep: StepRef = {
    home: "user:duct-systems",
    sha256: "a".repeat(64),
    label: "Save friction rate at user home",
  };
  let undone = false;
  const client = {
    response: vi.fn(async (id: string, input: { body?: any }) => {
      if (id === "reads.value")
        return json(
          answer({
            rows: [],
            undo: undone ? null : homeStep,
            redo: undone ? homeStep : null,
            refusal: {
              undo: undone ? "Nothing to undo" : null,
              redo: undone ? null : "Nothing to redo",
            },
          }),
        );
      if (id === "work.history") {
        undone = input.body.direction === "undo";
        return json({ ok: true });
      }
      throw Error(`unexpected ${id}`);
    }),
  };

  const hook = renderHook(() =>
    useWorkTimeline({
      works: [settingsKey],
      route: "settings",
      feed: feed.feed,
      client: client as never,
    }),
  );
  await waitFor(() => expect(feed.sources).toHaveLength(1));
  act(() => feed.source.ping(1));
  await waitFor(() => expect(hook.result.current.timeline?.undo).toEqual(homeStep));

  await act(async () => {
    const err = await hook.result.current.step("undo");
    expect(err).toBeNull();
  });
  expect(client.response).toHaveBeenCalledWith(
    "work.history",
    expect.objectContaining({
      params: { route: "settings" },
      body: expect.objectContaining({ direction: "undo", expected: homeStep }),
    }),
  );
});

test("settings: homeHandle sends the draft's base SHA rather than a refreshed read SHA", async () => {
  const sent: unknown[] = [];
  const refreshedRead = {
    settings: {
      ducts: [
        {
          tier: "firm",
          home: "/firm",
          path: "/firm/Settings/ducts.json",
          sha256: "b".repeat(64),
          json: { designFriction: 0.085 },
        },
      ],
    },
  };
  const door = homeHandle(
    ["setting", "ducts", "firm", "designFriction"],
    refreshedRead,
    async (request) => void sent.push(request),
    "a".repeat(64),
  );
  expect(await door.stage(0.11)).toBeNull();
  expect(sent).toEqual([
    {
      owner: "ducts",
      tier: "firm",
      path: ["designFriction"],
      value: 0.11,
      expectedSha256: "a".repeat(64),
    },
  ]);
});

test("routeManifest lists all 7 migrated editing routes for One Find without Route-Kernel declarations", () => {
  const keys = new Set<string>(routeManifest.map((entry) => entry.key));
  for (const key of ["rooms", "settings", "families", "pods", "duct-systems", "fans", "takeoffs"])
    expect(keys.has(key)).toBe(true);
});
