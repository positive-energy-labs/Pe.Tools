import { memoryLanding } from "@pe/runtime";
import { z } from "zod";
import { recordRead, writeAct } from "../../src/read-fences.ts";
import { selectedAct } from "../bridge-fixture.ts";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { mkdtemp } from "../../../../tests/isolated-home/storage.ts";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Queue } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { RouteWorkspace } from "@pe/runtime";
import { address, receiptStampSchema } from "@pe/agent-contracts";
import { product, regionCode, roomsWork, takeoffsWork } from "@pe/rooms-contract/product";
import {
  captureStore,
  journalAt,
  settle,
  testRegistry,
  testDocumentMarks,
} from "../effect-test.ts";
import { fixtureNative } from "../fixture-native.ts";
import { withRoomsSheet } from "@pe/rooms-host/tests/rooms-sheet";
import { nativeRecordingRequest } from "../native-recordings.ts";
import { bindControl } from "../../src/control.ts";
import { nativeRequestSchema } from "@pe/host-contracts/decoders";
import type { HostOpResponse } from "@pe/host-contracts/operation-types";

const unreadableRooms: NonNullable<HostOpResponse<"takeoffs.record-replacements">["regions"]> = {
  owner: "rooms-regions",
  status: "Invalid",
  reason: "Rooms data needs a regions map",
  rawUtf8Sha256: "a".repeat(64),
};

test.each([null, unreadableRooms])(
  "a confirmed room draw seals replacement %j and consumes only its staged intent",
  async (replacing) => {
    const directory = await mkdtemp(join(tmpdir(), "pe-rooms-draw-"));
    const native = await fixtureNative(join(directory, "native"), "fresh-rooms.draw");
    const socket = await native.connect();
    native.reportTakeoffReplacements({ regions: replacing, registry: null });
    let state: unknown;
    const workspace = withRoomsSheet(
      new RouteWorkspace({
        publicationActor: () => ({ kind: "human", via: "local" }),
        registrations: [{ spec: roomsWork }],
        store: {
          ...memoryLanding(),
          moveState: async () => {
            throw new Error("Unexpected Work move in this fixture");
          },
          getState: async () => state,
          setState: async ({ value }) => {
            state = structuredClone(value);
          },
        },
      }),
    );
    const key = {
      binding: "document" as const,
      target: fixtureDocumentKey(address("C:/model.rvt")),
      route: "rooms",
    };
    const post = native.actions(
      { workspace, marks: testDocumentMarks(native.bridge) },
      captureStore(directory),
    );
    const submit = async (id: string, command: string, revision: number) => {
      const response = await post({
        id,
        key: command,
        target: { kind: "document", ...selectedAct },
        input: { work: { key, revision } },
      });
      expect([200, 202], await response.clone().text()).toContain(response.status);
      return native.journal.wait(id);
    };
    try {
      const { role: _nativeNullRole, ...draw } = nativeRecordingRequest("fresh-rooms.draw");
      await workspace.publish(
        key,
        "rooms",
        [
          { path: ["writeIntent", "rooms.draw"], value: { edit: { value: draw } } },
          {
            path: ["writeIntent", "rooms.partition"],
            value: { edit: { value: { view: draw.view } } },
          },
        ],
        0,
      );
      const plan = await submit("plan", "rooms.draw.preview", 1);
      expect(plan, JSON.stringify(plan)).toMatchObject({
        state: "succeeded",
        result: { evidence: { regions: replacing } },
      });
      const receipt = await submit("draw", "rooms.draw", 1);
      expect(receipt).toMatchObject({
        state: "succeeded",
        result: { elementId: expect.any(Number), uniqueId: expect.any(String) },
      });
      const current = (await workspace.read(key, "rooms"))!;
      const doc = roomsWork.schema.parse(current.doc);
      expect(doc.writeIntent?.["rooms.partition"]?.edit?.value).toEqual({ view: draw.view });
      for (const command of ["rooms.draw.preview", "rooms.draw"])
        expect(await submit(`repeat-${command}`, command, current.revision)).toMatchObject({
          state: "failed",
          notDispatched: true,
          error: expect.stringContaining("No rooms.draw is staged"),
        });
      expect(await submit("draw", "rooms.draw", 1)).toEqual(receipt);
      expect(native.calls.map((call) => call.key)).toEqual(["rooms.draw"]);
      if (replacing) expect(native.calls[0]?.input).toMatchObject({ replacing });
      expect(doc.writeIntent?.["rooms.draw"]?.edit).toBeNull();
    } finally {
      await native.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.each(["adopt", "partition"] as const)(
  "Takeoffs %s preview accepts readWorks and apply dispatches strict native input",
  async (verb) => {
    const directory = await mkdtemp(join(tmpdir(), "pe-takeoffs-plan-"));
    const leaf = `takeoffs.${verb}` as const;
    const action = leaf;
    const native = await fixtureNative(join(directory, "native"), `fresh-${leaf}`);
    const registry = verb === "adopt" ? { ...unreadableRooms, owner: "takeoff-systems" } : null;
    const evidence = { regions: unreadableRooms, registry };
    native.reportTakeoffReplacements(evidence);
    const socket = await native.connect();
    let state: unknown;
    const workspace = new RouteWorkspace({
      publicationActor: () => ({ kind: "human", via: "local" }),
      registrations: [{ spec: takeoffsWork }],
      store: {
        ...memoryLanding(),
        moveState: async () => {
          throw new Error("Unexpected Work move in this fixture");
        },
        getState: async () => state,
        setState: async ({ value }) => {
          state = structuredClone(value);
        },
      },
    });
    const key = {
      binding: "document" as const,
      route: "takeoffs",
      target: fixtureDocumentKey(address("C:/model.rvt")),
    };
    const post = native.actions(
      { workspace, marks: testDocumentMarks(native.bridge) },
      captureStore(directory),
    );
    try {
      await workspace.publish(
        key,
        "takeoffs",
        [
          {
            path: ["writeIntent", action],
            value: {
              edit: {
                value:
                  verb === "adopt"
                    ? { views: [nativeRecordingRequest(`fresh-${leaf}`)] }
                    : nativeRecordingRequest(`fresh-${leaf}`),
              },
            },
          },
        ],
        0,
      );
      const work = { key, revision: (await workspace.read(key, "takeoffs"))!.revision };
      const invoke = async (id: string, command: string) => {
        const response = await post({
          id,
          key: command,
          target: { kind: "document", ...selectedAct },
          input: { work, ...(id === "unplanned" ? {} : { readWorks: {} }) },
        });
        expect([200, 202], await response.clone().text()).toContain(response.status);
        return native.journal.wait(id);
      };
      expect(await invoke("unplanned", action)).toMatchObject({
        state: "failed",
        notDispatched: true,
        refusal: { code: "preview.stale" },
      });
      expect(native.calls).toEqual([]);
      expect(await invoke("plan", `${action}.preview`)).toMatchObject({
        state: "succeeded",
        result: { previewOnly: true, evidence },
      });
      expect(native.calls).toEqual([]);
      expect(await invoke("apply", action)).toMatchObject({ state: "succeeded" });
      expect(native.calls.map((call) => call.key)).toEqual([leaf]);
      expect(native.calls[0]!.input).toMatchObject({
        replacing: unreadableRooms,
        ...(registry ? { replacingRegistry: registry } : {}),
      });
      expect(nativeRequestSchema(leaf).safeParse(native.calls.at(-1)!.input).success).toBe(true);
    } finally {
      await native.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

const rosterRefusals = {
  newer: "the stored _PE_RoomsRegions blob is unreadable (a newer Pe wrote version 2; update Pe)",
  recoverable:
    "Rooms data needs a regions map. Preview and apply rooms.draw, rooms.partition, or takeoffs.adopt to recover it.",
};

test.each([
  "selected",
  "unrelated",
  "none",
  "gone",
  "unreadable",
  "elsewhere",
  "newer",
  "recoverable",
] as const)(
  "recorded Rooms sheet admission fences %s changes and a current preview retires only confirmed field values",
  async (changed) => {
    const directory = await mkdtemp(join(tmpdir(), "pe-rooms-recorded-"));
    const native = await fixtureNative(
      join(directory, "native"),
      "fresh-rooms.write",
      "fresh-rooms.partition",
    );
    const socket = await native.connect();
    // "elsewhere": the Work was staged on another document than the one the commands target.
    const key = {
      binding: "document" as const,
      target: fixtureDocumentKey(
        address(changed === "elsewhere" ? "C:/other.rvt" : "C:/model.rvt"),
      ),
      route: "rooms",
    };
    const regions = nativeRecordingRequest("fresh-rooms.write").regions as {
      uniqueId: string;
      name: string;
    }[];
    native.reportTrackedRooms(regions.map(({ uniqueId }) => uniqueId));
    const a = regionCode(regions[0]!.uniqueId),
      b = regionCode(regions[1]!.uniqueId);
    let state: unknown;
    const work = withRoomsSheet(
      new RouteWorkspace({
        publicationActor: () => ({ kind: "human", via: "local" }),
        registrations: [{ spec: roomsWork }],
        store: {
          ...memoryLanding(),
          moveState: async () => {
            throw new Error("Unexpected Work move in this fixture");
          },
          getState: async () => state,
          setState: async ({ value }) => {
            state = structuredClone(value);
          },
        },
      }),
    );
    const runs = testRegistry();
    const run = { thread: "rooms-recorded", turn: "write" };
    runs.register(run);
    bindControl({ runs });
    const post = native.actions(
      { workspace: work, marks: testDocumentMarks(native.bridge) },
      captureStore(directory),
    );
    const submit = async (
      id: string,
      command: string,
      revision: number,
      caller?: Parameters<typeof post>[1],
    ) => {
      const response = await post(
        {
          id,
          key: command,
          target: { kind: "document", ...selectedAct },
          input: { work: { key, revision } },
        },
        caller,
      );
      expect([200, 202], await response.clone().text()).toContain(response.status);
      return native.journal.wait(id);
    };
    const gone = "8a0c1e3f-0000-4000-8000-000000000001-00715157";
    try {
      if (changed === "unreadable")
        native.reportTakeoffReplacements({ regions: unreadableRooms, registry: null });
      if (changed === "newer" || changed === "recoverable")
        native.reportRoomsUnreadable(rosterRefusals[changed]);
      await work.publish(
        key,
        "rooms",
        [...regions, ...(changed === "gone" ? [{ uniqueId: gone, name: "Gone" }] : [])].map(
          (region) => ({
            path: ["name", regionCode(region.uniqueId)],
            value: { edit: { value: region.name } },
          }),
        ),
        0,
      );
      const revision = (await work.read(key, "rooms"))!.revision;
      const preview = await submit("preview", "sheet.plan", revision, {
        kind: "pea",
        context: "rooms-recorded",
        thread: run.thread,
        run,
        root: run,
      });
      if (changed === "elsewhere") {
        // The kernel's admission, not Rooms: neither the plan nor the write reaches Revit.
        const fenced = {
          state: "failed",
          notDispatched: true,
          refusal: { kind: "domain", code: "work.target" },
        };
        expect(preview).toMatchObject(fenced);
        expect(await submit("elsewhere-apply", "sheet.apply", revision)).toMatchObject(fenced);
        const { view } = nativeRecordingRequest("fresh-rooms.partition");
        await work.publish(
          key,
          "rooms",
          [{ path: ["writeIntent", "rooms.partition"], value: { edit: { value: { view } } } }],
          revision,
        );
        const staged = (await work.read(key, "rooms"))!.revision;
        for (const command of ["rooms.partition.preview", "rooms.partition"])
          expect(await submit(command, command, staged)).toMatchObject(fenced);
        expect(native.calls).toEqual([]);
        return;
      }
      if (changed === "newer" || changed === "recoverable") {
        // The roster's native reason is shown as given: no recovery advice for a record a newer Pe wrote.
        expect(preview).toMatchObject({
          state: "failed",
          notDispatched: true,
          error: rosterRefusals[changed],
          refusal: { kind: "domain", code: "rooms.record-unreadable" },
        });
        return;
      }
      if (changed === "unreadable") {
        expect(preview).toMatchObject({
          state: "failed",
          notDispatched: true,
          error: expect.stringMatching(/rooms.draw.*rooms.partition.*takeoffs.adopt/),
        });
        expect(await submit("refused-apply", "sheet.apply", revision)).toMatchObject({
          state: "failed",
          notDispatched: true,
        });
        expect(native.calls).toEqual([]);
        const partition = nativeRecordingRequest("fresh-rooms.partition");
        await work.publish(
          key,
          "rooms",
          [
            {
              path: ["writeIntent", "rooms.partition"],
              value: { edit: { value: { view: partition.view } } },
            },
          ],
          revision,
        );
        const recoveryRevision = (await work.read(key, "rooms"))!.revision;
        expect(
          await submit("partition-plan", "rooms.partition.preview", recoveryRevision),
        ).toMatchObject({
          state: "succeeded",
          result: { evidence: { regions: unreadableRooms } },
        });
        expect(await submit("partition", "rooms.partition", recoveryRevision)).toMatchObject({
          state: "succeeded",
        });
        expect(native.calls).toEqual([
          expect.objectContaining({
            key: "rooms.partition",
            input: expect.objectContaining({ replacing: unreadableRooms }),
          }),
        ]);
        return;
      }
      expect(preview).toMatchObject({
        state: "succeeded",
        ...(changed === "gone"
          ? {
              result: {
                writes: regions.map(({ uniqueId, name }) => ({ uniqueId, name })),
                refused: [{ uniqueId: gone, field: "name" }],
              },
            }
          : {}),
      });
      expect(native.calls).toEqual([]);
      // Pea's write asks nobody (ADR 0038); Work that moved after its preview refuses it at admission.
      if (changed === "selected" || changed === "unrelated")
        await work.publish(
          key,
          "rooms",
          [{ path: ["name", changed === "selected" ? a : b, "edit", "value"], value: "newer" }],
          revision,
        );
      const thread = { kind: "pea" as const, context: "rooms-recorded", thread: run.thread };
      if (changed === "none") {
        // Owner ruling 5 falsifier: Pea last read open 1; the document reopened as open 2 (live).
        recordRead(thread, { ...selectedAct, fence: { ...selectedAct.fence, openId: "open-1" } });
        const stale = await submit("stale-write", "sheet.apply", revision, {
          ...thread,
          run,
          root: run,
        });
        expect(stale, JSON.stringify(stale)).toMatchObject({
          state: "failed",
          notDispatched: true,
        });
        expect(JSON.stringify(stale)).toContain("stale-fence");
        expect(native.calls).toEqual([]);
      }
      recordRead(thread, selectedAct);
      const receipt = await submit("write", "sheet.apply", revision, {
        kind: "pea",
        context: "rooms-recorded",
        thread: run.thread,
        run,
        root: run,
      });
      if (changed !== "selected" && changed !== "unrelated")
        expect(receipt, JSON.stringify(receipt)).toMatchObject({ state: "succeeded" });
      else {
        expect(receipt).toMatchObject({
          state: "failed",
          notDispatched: true,
          refusal: { kind: "stale_revision" },
        });
        expect(native.calls).toEqual([]);
        const latest = (await work.read(key, "rooms"))!.revision;
        expect(await submit("fresh-preview", "sheet.plan", latest)).toMatchObject({
          state: "succeeded",
        });
        expect(await submit("fresh-write", "sheet.apply", latest)).toMatchObject({
          state: "succeeded",
        });
      }
      expect(native.calls.map((call) => call.key)).toEqual(["rooms.write"]);
      const current = roomsWork.schema.parse((await work.read(key, "rooms"))!.doc);
      for (const [index, key] of [a, b].entries())
        expect(current.name[key]?.edit ?? null).toEqual(
          (changed === "selected" || changed === "unrelated") &&
            index === (changed === "selected" ? 0 : 1)
            ? expect.objectContaining({ value: "newer" })
            : null,
        );
      if (changed === "gone") expect(current.name[regionCode(gone)]?.edit?.value).toBe("Gone");
      const values = regions.map((region) => ({
        uniqueId: region.uniqueId,
        name:
          (changed === "selected" || changed === "unrelated") &&
          region.uniqueId === regions[changed === "selected" ? 0 : 1]!.uniqueId
            ? "newer"
            : region.name,
      }));
      expect(native.calls[0]).toMatchObject({ action: "sheet.apply", input: { regions: values } });
    } finally {
      runs.closeAll();
      bindControl({ runs: undefined });
      await native.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("a room field under a key that is no region is refused by Work before any native write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pe-rooms-invalid-"));
  const native = await fixtureNative(join(directory, "native"), "fresh-rooms.write");
  const socket = await native.connect();
  let state: unknown;
  const work = withRoomsSheet(
    new RouteWorkspace({
      publicationActor: () => ({ kind: "human", via: "local" }),
      registrations: [{ spec: roomsWork }],
      store: {
        ...memoryLanding(),
        moveState: async () => {
          throw new Error("Unexpected Work move in this fixture");
        },
        getState: async () => state,
        setState: async ({ value }) => {
          state = value;
        },
      },
    }),
  );
  const key = {
    binding: "document" as const,
    target: fixtureDocumentKey(address("C:/model.rvt")),
    route: "rooms",
  };
  try {
    // A region is keyed by its SubjectRef: Work refuses any other key, so no command ever derives it.
    const published = await work.publish(
      key,
      "rooms",
      [{ path: ["name", "invalid-guid"], value: { edit: { value: "Authored room" } } }],
      0,
    );
    expect(published).toMatchObject({
      ok: false,
      hint: expect.stringContaining("name.invalid-guid"),
    });
    expect((await work.read(key, "rooms"))?.revision ?? 0).toBe(0);
    expect(native.calls).toEqual([]);
  } finally {
    await native.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("foreign Rooms Work is refused by real action admission before native preparation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pe-rooms-foreign-"));
  const native = await fixtureNative(join(directory, "native"));
  const socket = await native.connect();
  let state: unknown;
  const workspace = withRoomsSheet(
    new RouteWorkspace({
      publicationActor: () => ({ kind: "human", via: "local" }),
      registrations: [{ spec: roomsWork }],
      store: {
        ...memoryLanding(),
        moveState: async () => {
          throw new Error("Unexpected Work move in this fixture");
        },
        getState: async () => state,
        setState: async ({ value }) => {
          state = value;
        },
      },
    }),
  );
  const key = {
    binding: "document" as const,
    route: "rooms",
    target: fixtureDocumentKey(address("C:/another.rvt")),
  };
  try {
    await workspace.publish(
      key,
      "rooms",
      [
        {
          path: [
            "name",
            regionCode(nativeRecordingRequest("fresh-rooms.write").regions[0].uniqueId),
          ],
          value: { edit: { value: "Intent" } },
        },
      ],
      0,
    );
    const response = await native.actions({ workspace, marks: testDocumentMarks(native.bridge) })({
      id: "foreign",
      key: "sheet.plan",
      target: { kind: "document", ...selectedAct },
      input: { work: { key, revision: 1 } },
    });
    expect(response.status).toBeLessThan(400);
    expect(await native.journal.wait("foreign")).toMatchObject({
      state: "failed",
      notDispatched: true,
      refusal: { code: "work.target" },
    });
    expect(native.calls).toEqual([]);
  } finally {
    await native.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const recordedRegions = () =>
  z
    .array(z.object({ uniqueId: z.string(), name: z.string() }))
    .parse(nativeRecordingRequest("fresh-rooms.write").regions);

// Owner ruling 5: Pea's own plan read, never a seeded one, fences its write.
test.each(["live", "reopened"] as const)(
  "a Pea plan's read on the %s open fences its apply",
  async (open) => {
    const directory = await mkdtemp(join(tmpdir(), "pe-rooms-plan-fence-"));
    const native = await fixtureNative(join(directory, "native"), "fresh-rooms.write");
    try {
      const socket = await native.connect();
      const key = { binding: "document" as const, target: selectedAct.key, route: "rooms" };
      const regions = recordedRegions();
      native.reportTrackedRooms(regions.map(({ uniqueId }) => uniqueId));
      let state: unknown;
      const work = withRoomsSheet(
        new RouteWorkspace({
          publicationActor: () => ({ kind: "human", via: "local" }),
          registrations: [{ spec: roomsWork }],
          store: {
            ...memoryLanding(),
            moveState: async () => Promise.reject(Error("no move")),
            getState: async () => state,
            setState: async ({ value }) => void (state = structuredClone(value)),
          },
        }),
      );
      const run = { thread: `plan-fence-${open}`, turn: "write" };
      const runs = testRegistry();
      runs.register(run);
      bindControl({ runs });
      const post = native.actions(
        { workspace: work, marks: testDocumentMarks(native.bridge) },
        captureStore(directory),
      );
      const caller = {
        kind: "pea" as const,
        context: "rooms-recorded",
        thread: run.thread,
        run,
        root: run,
      };
      const updates = regions.map((r) => ({
        path: ["name", regionCode(r.uniqueId)],
        value: { edit: { value: r.name } },
      }));
      await work.publish(key, "rooms", updates, 0);
      const staged = await work.read(key, "rooms");
      if (!staged) throw Error("Missing staged Work");
      const revision = staged.revision;
      const submit = async (
        id: string,
        command: string,
        act: typeof selectedAct,
        openId: string,
      ) => {
        const target = { kind: "document" as const, ...act };
        await post({ id, key: command, target, input: { work: { key, revision } } }, caller);
        return native.journal.wait(id);
      };
      expect(await submit("plan", "sheet.plan", selectedAct, "selected-open")).toMatchObject({
        state: "succeeded",
      });
      const planned = { kind: "document" as const, ...selectedAct };
      expect(writeAct(caller, planned, false)).toEqual(selectedAct);
      expect(() => writeAct({ ...caller, thread: `${run.thread}-other` }, planned, false)).toThrow(
        "Read this document before writing it",
      );
      if (open === "live") {
        expect(await submit("apply", "sheet.apply", selectedAct, "selected-open")).toMatchObject({
          state: "succeeded",
        });
        expect(native.calls.map((call) => call.key)).toEqual(["rooms.write"]);
        return;
      }
      // The open moved to a new lifetime (open-2 fence) after the plan read; the key is kept. The
      // client sends the live fence. ADR 0060: the fence is part of the act the plan was admitted
      // on, so the reopened act finds no plan (preview.stale) before the recorded read is asked.
      const reopened = { ...selectedAct, fence: fixtureFence({ openId: "open-2" }) };
      const live = (await settle(native.bridge.snapshot(socket.target.session))).state;
      if (!live) throw Error("Missing open document inventory");
      const openDocuments = live.openDocuments.map((row) =>
        row.openId === "selected-open" ? { ...row, fence: reopened.fence } : row,
      );
      await settle(
        Queue.offer(
          socket.incoming,
          JSON.stringify({ kind: "StateSync", stateSync: { state: { ...live, openDocuments } } }),
        ).pipe(Effect.asVoid),
      );
      await vi.waitFor(async () =>
        expect(
          (await settle(native.bridge.snapshot(socket.target.session))).state?.openDocuments.some(
            (row) => row.fence?.openId === "open-2",
          ),
        ).toBe(true),
      );
      const old = await submit("old-read-apply", "sheet.apply", selectedAct, "selected-open");
      expect(old, JSON.stringify(old)).toMatchObject({ state: "failed", notDispatched: true });
      expect(JSON.stringify(old)).toContain("stale-fence");
      expect(native.calls).toEqual([]);
      const stale = await submit("apply", "sheet.apply", reopened, "selected-open");
      expect(stale, JSON.stringify(stale)).toMatchObject({ state: "failed", notDispatched: true });
      expect(JSON.stringify(stale)).toContain("Plan the current Work first");
      expect(native.calls).toEqual([]);
    } finally {
      await native.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

// An apply whose own Work retirement throws once still owes it: the next reconcile drains it from
// the stored row, so a fresh plan finds nothing staged and Revit is never written twice.
const recoveryScenarios = [
  "attempt",
  "sdk",
  "second-boot",
  "drift",
  "PU-31 crash",
  "PU-34 declaration",
] as const;
test.each(recoveryScenarios)("a native write retires at most once after %s", retireAfter);
async function retireAfter(scenario: (typeof recoveryScenarios)[number]) {
  const directory = await mkdtemp(join(tmpdir(), "pe-rooms-attempt-cut-"));
  const path = join(directory, "native");
  const journalPath = join(path, "partition-operations.json");
  const stamp = receiptStampSchema.parse({
    component: "host",
    lane: "dev",
    version: "dev",
    build: "original",
    commit: "a".repeat(40),
    installId: randomUUID(),
    processSessionId: randomUUID(),
  });
  const native = await fixtureNative({ path, stamp }, "fresh-rooms.write", "fresh-rooms.partition");
  const binding = vi.spyOn(native.journal, "bindCommands");
  const restart = (build: string) => {
    const environment = binding.mock.lastCall?.[0];
    if (!environment) throw Error("No command environment");
    const journal = journalAt(journalPath, Date.now, () => ({
      ...stamp,
      build,
      processSessionId: randomUUID(),
    }));
    journal.bindCommands(environment);
    return journal;
  };
  const runs = testRegistry();
  try {
    let socket = await native.connect();
    const key = { binding: "document" as const, target: selectedAct.key, route: "rooms" };
    const regions = recordedRegions();
    native.reportTrackedRooms(regions.map(({ uniqueId }) => uniqueId));
    let state: unknown;
    const work = withRoomsSheet(
      new RouteWorkspace({
        publicationActor: () => ({ kind: "human", via: "local" }),
        registrations: [{ spec: roomsWork }],
        store: {
          ...memoryLanding(),
          moveState: async () => Promise.reject(Error("no move")),
          getState: async () => state,
          setState: async ({ value }) => void (state = structuredClone(value)),
        },
      }),
    );
    runs.register({ thread: "attempt-cut", turn: "write" });
    bindControl({ runs });
    const post = native.actions(
      { workspace: work, marks: testDocumentMarks(native.bridge) },
      captureStore(directory),
    );
    const submit = async (id: string, command: string, revision: number) => {
      await post({
        id,
        key: command,
        target: { kind: "document", ...selectedAct },
        input: { work: { key, revision } },
      });
      return native.journal.wait(id);
    };
    const [region] = regions;
    if (!region) throw Error("Missing recorded region");
    const a = regionCode(region.uniqueId);
    await work.publish(
      key,
      "rooms",
      regions.map((r) => ({
        path: ["name", regionCode(r.uniqueId)],
        value: { edit: { value: r.name } },
      })),
      0,
    );
    const staged = await work.read(key, "rooms");
    if (!staged) throw Error("Missing staged Work");
    const revision = staged.revision;
    expect(await submit("plan", "sheet.plan", revision)).toMatchObject({ state: "succeeded" });
    const executor = binding.mock.lastCall?.[0].resolve("sheet.apply");
    if (!executor?.retire) throw Error("No retirement declaration");
    const declare = vi.spyOn(executor, "retire");
    const cut = vi.spyOn(work, "publish");
    const failRetirement = () => cut.mockRejectedValueOnce(Error("one-shot native retirement cut"));
    const declarationFails = scenario === "PU-34 declaration";
    const crashes = scenario === "PU-31 crash";
    let crashBytes: Buffer | undefined;
    if (crashes) {
      const markDispatched = native.journal.markDispatched.bind(native.journal);
      vi.spyOn(native.journal, "markDispatched").mockImplementation(async (...args) => {
        await markDispatched(...args);
        crashBytes = await readFile(journalPath);
      });
    }
    if (scenario === "attempt") failRetirement();
    else {
      if (declarationFails)
        declare.mockImplementationOnce(() => {
          throw Error("retirement declaration failed");
        });
      native.reportTouched("rooms.write", {
        kind: "wrote",
        transactions: [],
        modified: 1,
        added: 0,
        deleted: 0,
      });
      if (!declarationFails) native.loseNextReply("rooms.write");
    }
    const first = await submit("apply", "sheet.apply", revision);
    let owner = native.journal;
    if (scenario === "attempt") {
      expect(first).toMatchObject({ state: "incomplete", error: "one-shot native retirement cut" });
    } else if (declarationFails) {
      await owner.close();
      owner = restart(stamp.build);
      try {
        const recovered = await owner.recover("apply");
        expect(recovered).toMatchObject({
          state: "incomplete",
          retirements: "unrecorded",
          error: "retirement declaration failed",
          // PU-51a: the failure is stored with the answer, so the next boot reads why.
          steps: [{ state: "succeeded" }, { key: "work.retirement-declaration", state: "failed" }],
        });
        expect(declare).toHaveBeenCalledTimes(1);
        expect(
          roomsWork.schema.parse((await work.read(key, "rooms"))?.doc).name[a]?.edit,
        ).toBeTruthy();
      } finally {
        await owner.close();
      }
      return;
    } else {
      expect(first).toMatchObject({ state: "unknown" });
      native.makeLostReplyRecoverable();
      if (scenario !== "sdk") {
        await native.journal.close();
        if (crashes) {
          if (!crashBytes) throw Error("No journal checkpoint before the first answer");
          await writeFile(journalPath, crashBytes);
        }
        owner = restart(scenario === "drift" ? "changed" : stamp.build);
      }
    }
    if (scenario === "drift") {
      const receipt = await owner.recover("apply");
      expect(receipt).toMatchObject({
        state: "incomplete",
        retirements: "unrecorded",
        steps: [{ state: "succeeded" }],
      });
      expect(
        roomsWork.schema.parse((await work.read(key, "rooms"))?.doc).name[a]?.edit,
      ).toBeTruthy();
      expect(declare).not.toHaveBeenCalled();
      await owner.close();
      return;
    }
    if (scenario === "second-boot") {
      failRetirement();
      await expect(owner.recover("apply")).rejects.toThrow("one-shot native retirement cut");
      expect((await owner.list(undefined, "apply"))[0]?.retirements).toEqual([
        expect.objectContaining({ work: key, route: "rooms" }),
      ]);
      await owner.close();
      owner = restart("changed");
      declare.mockClear();
    }
    const drained = await owner.recover("apply");
    expect(drained.steps.at(-1)).toMatchObject({ key: "work.retire", state: "succeeded" });
    const after = await work.read(key, "rooms");
    if (!after) throw Error("Missing retired Work");
    expect(roomsWork.schema.parse(after.doc).name[a]?.edit).toBeNull();
    expect(declare).toHaveBeenCalledTimes(scenario === "second-boot" ? 0 : 1);
    if (scenario === "second-boot" || crashes) await owner.close();
    else {
      if (scenario === "sdk") socket = await native.connect();
      const again = await submit("plan-2", "sheet.plan", after.revision);
      if (again.state === "succeeded") await submit("apply-2", "sheet.apply", after.revision);
    }
    expect(native.calls.map((call) => call.key)).toEqual(["rooms.write"]);
  } finally {
    runs.closeAll();
    bindControl({ runs: undefined });
    await native.close();
    await rm(directory, { recursive: true, force: true });
  }
}
