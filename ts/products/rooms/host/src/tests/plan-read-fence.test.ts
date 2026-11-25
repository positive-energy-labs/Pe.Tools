import { z } from "zod";
import { memoryLanding } from "@pe/runtime";
import { selectedAct } from "../../../../../apps/host/tests/bridge-fixture.ts";
import { fixtureFence } from "../../../../../packages/agent-contracts/tests/document-fixture.ts";
import { mkdtemp } from "../../../../../tests/isolated-home/storage.ts";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Queue } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { RouteWorkspace } from "@pe/runtime";
import { regionCode, roomsWork } from "@pe/rooms-contract/product";
import {
  captureStore,
  settle,
  testRegistry,
  testDocumentMarks,
} from "../../../../../apps/host/tests/effect-test.ts";
import { fixtureNative } from "../../../../../apps/host/tests/fixture-native.ts";
import { withRoomsSheet } from "./rooms-sheet.ts";
import { nativeRecordingRequest } from "../../../../../apps/host/tests/native-recordings.ts";
import { receiptStampSchema } from "@pe/agent-contracts";
import { randomUUID } from "node:crypto";
import { journalAt } from "../../../../../apps/host/tests/effect-test.ts";
import { writeAct } from "../../../../../apps/host/src/read-fences.ts";
import { bindControl } from "../../../../../apps/host/src/control.ts";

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
          publicationAuthor: () => "human",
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
      runs.open(run);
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
        const target = {
          kind: "document" as const,
          ref: { session: socket.target.session, openId },
          ...act,
        };
        await post({ id, key: command, target, input: { work: { key, revision } } }, caller);
        return native.journal.wait(id);
      };
      expect(await submit("plan", "sheet.plan", selectedAct, "selected-open")).toMatchObject({
        state: "succeeded",
      });
      const planned = { kind: "document" as const, ref: socket.target, ...selectedAct };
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
      // The open moved to a new lifetime (open-2 fence) after the plan read; the ref is kept so the
      // plan still binds (a new openId is refused earlier, preview.stale). The client sends the live fence.
      // The plan seal also refuses this (it did at a3346240); the recorded read must not admit it.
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
      const stale = await submit("apply", "sheet.apply", reopened, "selected-open");
      expect(stale, JSON.stringify(stale)).toMatchObject({ state: "failed", notDispatched: true });
      expect(JSON.stringify(stale)).toContain("stale-fence");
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
        publicationAuthor: () => "human",
        registrations: [{ spec: roomsWork }],
        store: {
          ...memoryLanding(),
          moveState: async () => Promise.reject(Error("no move")),
          getState: async () => state,
          setState: async ({ value }) => void (state = structuredClone(value)),
        },
      }),
    );
    runs.open({ thread: "attempt-cut", turn: "write" });
    bindControl({ runs });
    const post = native.actions(
      { workspace: work, marks: testDocumentMarks(native.bridge) },
      captureStore(directory),
    );
    const submit = async (id: string, command: string, revision: number) => {
      await post({
        id,
        key: command,
        target: { kind: "document", ref: socket.target, ...selectedAct },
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
          steps: [{ state: "succeeded" }],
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
