import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/agent-contracts/tests/document-fixture.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Queue } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { fixtureNative } from "./fixture-native.ts";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { HOST_CONTRACT_VERSION } from "@pe/host-contracts/contracts";
import { boundOperations } from "../src/gateway-catalog.ts";
import { selectedAct } from "./bridge-fixture.ts";
import { approvedPea } from "./callers.ts";
import { settle } from "./effect-test.ts";

test("real native action admission retains one recorded availability catalog and refuses an unknown operation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-gateway-recorded-"));
  const native = await fixtureNative(dir, "retained-host-ops-catalog", "retained-script-Succeeded");
  const socket = await native.connect();
  const post = native.actions();
  try {
    for (const id of ["first", "second"]) {
      const response = await post({
        id,
        key: "scripting.execute",
        target: { kind: "document", ...selectedAct },
        input: { scriptContent: "WriteLine(1);" },
      });
      expect(response.status, await response.clone().text()).toBeLessThan(400);
      expect(await native.journal.wait(id)).toMatchObject({ state: "succeeded" });
    }
    expect(native.calls.filter((call) => call.key === "host.ops.catalog")).toHaveLength(1);
    expect(native.calls.filter((call) => call.key === "scripting.execute")).toHaveLength(2);
    expect(native.calls.every((call) => call.action === "scripting.execute")).toBe(true);
    const response = await post({
      id: "unknown",
      key: "fixture.unknown",
      target: { kind: "document", ...selectedAct },
      input: {},
    });
    expect(response.status).toBeLessThan(400);
    expect(await native.journal.wait("unknown")).toMatchObject({
      state: "failed",
      notDispatched: true,
    });
    expect(native.calls.some((call) => call.key === "fixture.unknown")).toBe(false);
  } finally {
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});
// UNPROVEN[no recording]: malformed catalog rows and a late catalog from a replaced socket.

test("a Pea WriteTransaction script with a new fence refuses when its last read predates the reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-dispatch-read-fence-"));
  const native = await fixtureNative(dir, "retained-host-ops-catalog", "retained-script-Succeeded");
  try {
    const socket = await native.connect();
    const post = native.actions();
    const caller = approvedPea("dispatch-read-fence");
    const key = "scripting.execute";
    const scriptContent = "WriteLine(1);";
    const read = await post.request(
      new Request("http://host/call", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pe-bridge-session-id": socket.target.session,
          "x-pe-document-key": encodeURIComponent(socket.target.key),
        },
        body: JSON.stringify({ key, request: { scriptContent, permissionMode: "ReadOnly" } }),
      }),
      caller,
    );
    expect(read.status, await read.text()).toBe(200);
    const scriptCalls = () => native.calls.filter((call) => call.key === key);
    expect(scriptCalls()).toHaveLength(1);

    const openId = "reopened-script-target";
    const reopened = { ...selectedAct, fence: fixtureFence({ openId }) };
    const snapshot = async () => {
      const { state } = await settle(native.bridge.snapshot(socket.target.session));
      if (!state) throw Error("Expected a connected bridge snapshot");
      return state;
    };
    const live = await snapshot();
    const openDocuments = live.openDocuments.map((doc) =>
      doc.openId === socket.target.fence.openId ? { ...doc, ...reopened, openId } : doc,
    );
    await settle(
      Queue.offer(
        socket.incoming,
        JSON.stringify({ kind: "StateSync", stateSync: { state: { ...live, openDocuments } } }),
      ),
    );
    await vi.waitFor(async () => expect((await snapshot()).openDocuments).toEqual(openDocuments));

    const id = "stale-script";
    const response = await post(
      {
        id,
        key,
        target: { kind: "document", ...reopened },
        input: { scriptContent, permissionMode: "WriteTransaction" },
      },
      caller,
    );
    expect(response.status, await response.text()).toBeLessThan(400);
    const receipt = await native.journal.wait(id);
    expect(receipt).toMatchObject({
      state: "failed",
      notDispatched: true,
      refusal: { kind: "domain", code: "stale-fence" },
    });
    expect(scriptCalls()).toHaveLength(1);
  } finally {
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Revit operation list joins the generated catalog and refuses an unknown key or contract by name", () => {
  const known = hostOpCatalog[0]!;
  expect(
    boundOperations({ hostContractVersion: HOST_CONTRACT_VERSION, keys: [known.key] }),
  ).toEqual([known]);
  expect(() =>
    boundOperations({
      hostContractVersion: HOST_CONTRACT_VERSION,
      keys: [known.key, "fixture.unknown"],
    }),
  ).toThrow(/generated catalog does not know: fixture\.unknown/);
  expect(() =>
    boundOperations({ hostContractVersion: HOST_CONTRACT_VERSION - 1, keys: [known.key] }),
  ).toThrow(new RegExp(`speaks host contract ${HOST_CONTRACT_VERSION - 1}`));
  // The pre-58 answer (full rows, no version) is not decoded as a key list.
  expect(() => boundOperations({ operations: [known] })).toThrow();
});
