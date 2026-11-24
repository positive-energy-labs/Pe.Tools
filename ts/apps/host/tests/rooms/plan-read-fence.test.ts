import { memoryLanding } from "@pe/runtime";
import { selectedAct } from "../bridge-fixture.ts";
import { fixtureFence } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
import { mkdtemp } from "../../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Queue } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { RouteWorkspace } from "@pe/runtime";
import { regionCode, roomsWork } from "@pe/rooms-contract/product";
import { captureStore, settle, testRegistry, testDocumentMarks } from "../effect-test.ts";
import { fixtureNative } from "../fixture-native.ts";
import { withRoomsSheet } from "@pe/rooms-host/tests/rooms-sheet";
import { nativeRecordingRequest } from "../native-recordings.ts";
import { bindControl } from "../../src/control.ts";

// Owner ruling 5: Pea's own plan read, never a seeded one, fences its write.
test.each(["live", "reopened"] as const)(
  "a Pea plan's read on the %s open fences its apply",
  async (open) => {
    const directory = await mkdtemp(join(tmpdir(), "pe-rooms-plan-fence-"));
    const native = await fixtureNative(join(directory, "native"), "fresh-rooms.write");
    try {
      const socket = await native.connect();
      const key = { binding: "document" as const, target: selectedAct.key, route: "rooms" };
      const regions = nativeRecordingRequest("fresh-rooms.write").regions as {
        uniqueId: string;
        name: string;
      }[];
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
      const revision = (await work.read(key, "rooms"))!.revision;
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
      const live = (await settle(native.bridge.snapshot(socket.target.session))).state!;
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
          (await settle(native.bridge.snapshot(socket.target.session))).state!.openDocuments.some(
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
