import { memoryLanding } from "@pe/runtime";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { nativeResponseSchema } from "@pe/host-contracts/decoders";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { Effect, Queue } from "effect";
import { RouteWorkspace } from "@pe/runtime";
import { address, bindWork, catalogWorkSpecs } from "@pe/agent-contracts";
import { fixtureNative } from "./fixture-native.ts";
import { nativeRecordings } from "./native-recordings.ts";
import { settle, testDocumentMarks } from "./effect-test.ts";
import { selectedAct } from "./bridge-fixture.ts";

test("the HTTP act door refuses a Save As epoch, a same-central sibling fence, and an ambiguous key before dispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-act-fence-"));
  const native = await fixtureNative(join(dir, "native"));
  const old = fixtureFence({ openId: "selected-open" });
  const current = { ...old, keyEpoch: 1 };
  const sibling = fixtureFence({ openId: "other-open" });
  const key = fixtureDocumentKey("project:file:c:/local-a.rvt");
  const centralPath = "C:/central.rvt";
  const row = {
    openId: current.openId,
    fence: current,
    key,
    centralPath,
    title: "Local A",
    isFamilyDocument: false,
    isActive: true,
    projectHome: null,
  };
  try {
    const socket = await native.connect({
      openDocuments: [
        row,
        {
          ...row,
          openId: sibling.openId,
          fence: sibling,
          key: fixtureDocumentKey("project:file:c:/local-b.rvt"),
          title: "Local B",
          isActive: false,
        },
      ],
    });
    const post = native.actions();
    const attempt = async (id: string, fence: typeof current, code: string) => {
      const response = await post({
        id,
        key: "parameter-links.apply",
        target: { kind: "document", key, fence },
        input: { work: { key: bindWork("parameter-links", key), revision: 0 } },
      });
      expect(response.status, await response.clone().text()).toBeLessThan(400);
      expect(await native.journal.wait(id)).toMatchObject({
        state: "failed",
        notDispatched: true,
        refusal: { code },
      });
    };
    await attempt("old-epoch", old, "stale-fence");
    await attempt("sibling-fence", sibling, "stale-fence");
    await native.connect(
      {
        openDocuments: [{ ...row, fence: { ...row.fence, incarnationId: "second-process" } }],
      },
      43,
    );
    await attempt("duplicate-key", current, "ambiguous");
    expect(native.calls).toEqual([]);
  } finally {
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["current", "moved", "unreadable", "save-as-during-read"] as const)(
  "recorded parameter-links %s base runs real plan/apply admission and preserves unstaged stored ids",
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), "pe-catalog-recorded-"));
    const native = await fixtureNative(
      join(dir, "native"),
      "sdk-revit.detail.parameter-links",
      "sdk-revit.apply.parameter-links",
    );
    const socket = await native.connect();
    let state: unknown;
    const workspace = new RouteWorkspace({
      publicationActor: () => ({ kind: "human", via: "local" }),
      registrations: [{ spec: catalogWorkSpecs["parameter-links"] }],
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
      target: fixtureDocumentKey(address("C:/model.rvt")),
      route: "parameter-links",
    };
    const body = nativeRecordings("sdk-revit.detail.parameter-links").responses[
      "revit.detail.parameter-links"
    ] as any;
    const replacement = {
      owner: "parameter-links",
      status: "Invalid" as const,
      reason: "unreadable profile",
      rawUtf8Sha256: "c".repeat(64),
    };
    if (mode === "unreadable") {
      const reply = native.transport.reply;
      native.transport.reply = (action, operation, input) => {
        const value = reply(action, operation, input);
        return operation === "revit.detail.parameter-links"
          ? {
              ...nativeResponseSchema("revit.detail.parameter-links").parse(value),
              profile: null,
              replacement,
            }
          : value;
      };
    }
    const { id: _id, ...definition } = body.profile.definitions[0];
    const post = native.actions({ workspace, marks: testDocumentMarks(native.bridge) });
    if (mode === "save-as-during-read") {
      const newKey = fixtureDocumentKey("C:/renamed.rvt");
      native.onRequest(async (operation) => {
        if (operation !== "revit.detail.parameter-links") return;
        const state = (await settle(native.bridge.snapshot(socket.target.session))).state;
        if (!state) throw Error("Expected an open roster");
        const openDocuments = state.openDocuments.map((row) =>
          row.openId === socket.target.fence.openId
            ? { ...row, key: newKey, fence: { ...selectedAct.fence, keyEpoch: 1 } }
            : row,
        );
        await settle(
          Queue.offer(
            socket.incoming,
            JSON.stringify({
              kind: "StateSync",
              stateSync: { state: { ...state, openDocuments } },
            }),
          ).pipe(Effect.asVoid),
        );
        await vi.waitFor(async () => {
          const next = await settle(native.bridge.snapshot(socket.target.session));
          expect(
            next.state?.openDocuments.find((row) => row.openId === socket.target.fence.openId)?.key,
          ).toBe(newKey);
        });
      });
    }
    const execute = async (id: string, command: string) => {
      const response = await post({
        id,
        key: command,
        target: { kind: "document", ...selectedAct },
        input: {
          work: { key, revision: (await workspace.read(key, "parameter-links"))!.revision },
        },
      });
      expect(response.status, await response.clone().text()).toBeLessThan(400);
      return native.journal.wait(id);
    };
    try {
      await workspace.publish(
        key,
        "parameter-links",
        [{ path: ["definitions", "authored-extra"], value: { edit: { value: definition } } }],
        0,
      );
      const plan = await execute("plan", "parameter-links.apply.plan");
      if (mode === "save-as-during-read") {
        expect(plan).toMatchObject({ state: "failed", notDispatched: true });
        expect(JSON.stringify(plan)).toContain("No attached Revit session is document");
        return;
      }
      expect(plan, JSON.stringify(plan)).toMatchObject({ state: "succeeded" });
      expect(native.calls.map((call) => call.key)).toEqual(["revit.detail.parameter-links"]);
      if (mode === "moved") native.select("sdk-earlier-parameter-links");
      const applied = await execute("apply", "parameter-links.apply");
      if (mode === "moved") {
        expect(applied, JSON.stringify(applied)).toMatchObject({
          state: "failed",
          notDispatched: true,
          refusal: { code: "preview.stale" },
        });
        expect(native.calls.some((call) => call.key === "revit.apply.parameter-links")).toBe(false);
      } else {
        expect(applied, JSON.stringify(applied)).toMatchObject({ state: "succeeded" });
        expect(native.calls.at(-1)).toMatchObject({
          key: "revit.apply.parameter-links",
          action: "parameter-links.apply",
          input: {
            reconcile: true,
            ...(mode === "unreadable" && { replacement }),
            profile: {
              formatVersion: body.profile.formatVersion,
              assignments: mode === "unreadable" ? [] : body.profile.assignments,
              definitions: [
                ...(mode === "unreadable" ? [] : body.profile.definitions),
                { ...definition, id: "authored-extra" },
              ],
            },
          },
        });
      }
      expect(
        catalogWorkSpecs["parameter-links"].schema.parse(
          (await workspace.read(key, "parameter-links"))!.doc,
        ).definitions["authored-extra"].edit,
      ).toBeTruthy();
    } finally {
      await native.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("data-table governor refuses the real plan before any native request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-data-table-refused-"));
  const native = await fixtureNative(join(dir, "native"));
  const socket = await native.connect();
  let state: unknown;
  const workspace = new RouteWorkspace({
    publicationActor: () => ({ kind: "human", via: "local" }),
    registrations: [{ spec: catalogWorkSpecs["data-tables"] }],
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
  });
  const key = {
    binding: "document" as const,
    target: fixtureDocumentKey(address("C:/model.rvt")),
    route: "data-tables",
  };
  try {
    await workspace.publish(
      key,
      "data-tables",
      [{ path: ["name"], value: { edit: { value: "Authored table" } } }],
      0,
    );
    const response = await native.actions({ workspace, marks: testDocumentMarks(native.bridge) })({
      id: "plan",
      key: "data-table.apply.plan",
      target: { kind: "document", ...selectedAct },
      input: { work: { key, revision: 1 } },
    });
    expect(response.status).toBeLessThan(400);
    expect(await native.journal.wait("plan")).toMatchObject({
      state: "failed",
      refusal: { code: "catalog.table-base-required" },
    });
    expect(native.calls).toEqual([]);
  } finally {
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});
