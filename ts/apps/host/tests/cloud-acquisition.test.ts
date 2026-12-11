import { readCredential } from "@pe/host-contracts/credential-read";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { afterEach, expect, test } from "vite-plus/test";
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instancesLaunchSchema } from "@pe/host-contracts/agent";
import { acquiredDocuments, foldAcquisitions, planAcquisition } from "../src/acquisition.ts";
import { downloadCloudVersion } from "../src/cloud-version.ts";
import { bindCommandRuntime } from "../src/command-registry.ts";
import { Effect } from "effect";
import { crossingOf } from "./callers.ts";
import { replay } from "./sdk-replay.ts";
import { installFakeSdkCli } from "./sdk-cli-fixture.ts";
import { detachedBridge, captureStore, machineOwner, journalAt, testOffer } from "./effect-test.ts";
import { unreadLeg } from "../src/update-reader.ts";
const folders: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
async function folder() {
  const dir = await mkdtemp(join(tmpdir(), "pe-cloud-version-"));
  folders.push(dir);
  return dir;
}
const source =
  "cld://US/{11111111-1111-1111-1111-111111111111}Project/{22222222-2222-2222-2222-222222222222}Tower.rvt";
const version = {
  projectId: "b.11111111-1111-1111-1111-111111111111",
  itemId: "urn:adsk.wipprod:dm.lineage:model",
  versionId: "urn:adsk.wipprod:fs.file:vf.model?version=7",
};
const into = { start: { year: "2025", owner: "pea", addins: "on" } } as const;
test("cloud acquisition refuses a model identity without an immutable version before allocation", () => {
  expect(() =>
    planAcquisition(
      "cloud",
      "C:/pea-work",
      { kind: "create", year: "2025" },
      { source, into },
      false,
    ),
  ).toThrow("immutable APS version");
});
test("the acquisition contract freezes an explicit version and reserves local baseline/work paths", () => {
  const launch = instancesLaunchSchema.parse({ source, into, cloudVersion: version });
  const intent = planAcquisition(
    "cloud",
    "C:/pea-work",
    { kind: "create", year: "2025" },
    launch,
    false,
  );
  expect(intent.document!.origin).toMatchObject({
    kind: "version-copy",
    source,
    version,
    detach: true,
  });
  expect(intent.document!.origin).toHaveProperty("baseline");
  expect(intent.document!.origin).toHaveProperty("work");
});
const resource = {
  data: {
    type: "versions",
    id: version.versionId,
    attributes: {
      extension: {
        data: {
          projectGuid: "11111111-1111-1111-1111-111111111111",
          modelGuid: "22222222-2222-2222-2222-222222222222",
        },
      },
    },
    relationships: {
      item: { data: { id: version.itemId } },
      storage: { data: { id: "urn:adsk.objects:os.object:bucket/model.rvt" } },
    },
  },
};
function apsResponses(body = resource) {
  const responses = [
    Response.json(body),
    Response.json({ status: "complete", url: "https://storage.example/model" }),
    new Response("immutable-version-seven"),
  ];
  const calls: Array<Parameters<typeof fetch>> = [];
  const request: typeof fetch = async (...args) => {
    calls.push(args);
    const response = responses.shift();
    if (!response) throw Error("Unexpected APS request");
    return response;
  };
  return Object.assign(request, { calls });
}
test("APS download validates immutable lineage, hashes exact bytes and never sends the bearer to storage", async () => {
  const to = join(await folder(), "baseline.rvt");
  const request = apsResponses();
  const result = await downloadCloudVersion(source, version, to, {
    token: async () => readCredential("fixture:cloud-acquisition.test:0", () => "test-bearer"),
    fetch: request,
  });
  expect(await readFile(to, "utf8")).toBe("immutable-version-seven");
  expect(result).toMatchObject({
    version,
    bytes: 23,
    sha256: createHash("sha256").update("immutable-version-seven").digest("hex"),
  });
  expect(request.calls[0]![0]).toContain(encodeURIComponent(version.versionId));
  expect(request.calls[0]![1]!.headers).toEqual({ authorization: "Bearer test-bearer" });
  expect(request.calls[2]![1]!.headers).toBeUndefined();
  await expect(
    downloadCloudVersion(source, version, to, {
      token: async () => readCredential("fixture:cloud-acquisition.test:1", () => "test-bearer"),
      fetch: apsResponses(),
    }),
  ).rejects.toThrow();
  expect(await readFile(to, "utf8")).toBe("immutable-version-seven");
});
test("a changed version or model identity refuses before download and allocation", async () => {
  const to = join(await folder(), "baseline.rvt");
  const request = apsResponses({
    ...resource,
    data: { ...resource.data, id: version.versionId.replace("7", "8") },
  });
  await expect(
    downloadCloudVersion(source, version, to, {
      token: async () => readCredential("fixture:cloud-acquisition.test:2", () => "test-bearer"),
      fetch: request,
    }),
  ).rejects.toThrow("lineage");
  expect(request.calls).toHaveLength(1);
  await expect(readFile(to)).rejects.toMatchObject({ code: "ENOENT" });
});
test("recorded SDK envelopes: only the downloaded local work file crosses the acquisition open boundary", async () => {
  const dir = await folder();
  const owner = journalAt(join(dir, "actions.json"), Date.now);
  const base = JSON.parse(replay("session-list"));
  const row = base.result.sessions.find(
    (row: { case: string }) => row.case === "controlled-active",
  );
  row.shape.posture = "background";
  row.execution = { allowed: true, code: null, detail: null };
  const update = {
    plan: null,
    receipt: null,
    requestId: null,
    admittedPlanId: null,
    planLeg: unreadLeg(),
    receiptLeg: unreadLeg(),
    lifecycle: { state: "idle" as const },
    showUpdateResult: false,
    automatic: true,
  };
  machineOwner({
    actions: () => owner.list(),
    host: async () => {
      throw Error("not needed");
    },
    peers: async () => [],
    years: async () => [],
    sessions: async () => [
      {
        ...row,
        observedAtUtc: new Date().toISOString(),
        bridge: { bridge: "ready", documents: [] },
      },
    ],
    documents: async () => ({ state: "ok", documents: [] }),
    holdings: async () => null,
    attachments: async () => [],
    update: {
      current: () => update,
      refresh: async () => update,
      apply: async () => update,
      automaticPending: () => false,
      timings: async () => null,
      observe: () => () => {},
      stopping: () => {},
      announce: () => {},
      setAutomatic: async () => update,
    },
  });
  const peaWork = join(dir, "pea-work");
  const calls: string[][] = [];
  const requestIdOf = (args: readonly string[]) => {
    const at = args.indexOf("--request-id");
    return at >= 0 ? args[at + 1] : undefined;
  };
  const sdk = async (args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === "session")
      return args[1] === "list"
        ? replay("session-list", { result: { sessions: [row] } })
        : replay("session-start", { result: { session: row, requestId: requestIdOf(args) } });
    if (args[0] !== "doc" || args[1] !== "open")
      throw Error(`unexpected SDK effect ${args.join(" ")}`);
    expect(await readFile(args[2]!, "utf8")).toBe("immutable-version-seven");
    expect(args).toContain("--detach");
    expect(args.slice(args.indexOf("--links"), args.indexOf("--links") + 2)).toEqual([
      "--links",
      "refuse",
    ]);
    expect(args).not.toContain("--unsynced");
    expect(args[2]).not.toContain("cld:");
    return replay("doc-open", {
      result: { document: { path: args[2], ...cloudAct }, requestId: requestIdOf(args) },
    });
  };
  cleanups.push(await installFakeSdkCli(sdk));
  const bridge = detachedBridge();
  bindCommandRuntime(
    owner,
    bridge,
    testOffer(captureStore(join(dir, "captures"))),
    {
      peaWork,
      downloadVersion: (source, version, to) =>
        downloadCloudVersion(source, version, to, {
          token: async () =>
            readCredential("fixture:cloud-acquisition.test:3", () => "test-bearer"),
          fetch: apsResponses(),
        }),
    },
    () => Effect.fail(Error("Instances must dispatch through the SDK")),
  );
  const started = await owner.invoke(
    {
      id: "process",
      key: "instances.start",
      target: { kind: "host" },
      input: into.start,
    },
    crossingOf("human"),
  );
  expect((await owner.wait(started.id)).state).toBe("succeeded");
  calls.length = 0;
  const admitted = await owner.invoke(
    {
      id: "version",
      key: "instances.open",
      target: { kind: "sdk-session", selection: { id: row.id } },
      input: { source, cloudVersion: version, into: { session: { id: row.id } } },
    },
    crossingOf("human"),
  );
  const receipt = await owner.wait(admitted.id);
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ state: "succeeded" });
  expect(receipt.steps.map((step) => step.key)).toEqual([
    "acquisition.baseline",
    "acquisition.work",
    "instances.open",
  ]);
  expect(receipt.steps[0]).toMatchObject({
    state: "succeeded",
    result: { version, storageId: resource.data.relationships.storage.data.id },
  });
  expect(calls.filter((args) => args[0] === "doc")).toHaveLength(1);
  const acquisitions = foldAcquisitions(await owner.list());
  const native = { openId: "e".repeat(32), isWorkshared: false, isDetached: true };
  for (const isCloud of [null, true, undefined])
    expect(
      acquiredDocuments(acquisitions, row.process, [{ ...native, isCloud }], [cloudAct]).size,
    ).toBe(0);
  expect(
    acquiredDocuments(acquisitions, row.process, [{ ...native, isCloud: false }], [cloudAct]).size,
  ).toBe(1);
});
test("version acquisition never substitutes a reload, a template, a local source, or unverified links", () => {
  for (const change of [
    {
      reload: {
        key: fixtureDocumentKey("reloaded"),
        fence: fixtureFence({ openId: "reloaded-open" }),
      },
    },
    { template: true },
    { source: "C:/local.rvt" },
    { links: "allow" as const },
  ])
    expect(() =>
      planAcquisition(
        "cloud",
        "C:/pea-work",
        { kind: "create", year: "2025" },
        { source, into, cloudVersion: version, ...change },
        false,
      ),
    ).toThrow();
});

const cloudAct = {
  key: fixtureDocumentKey("version-copy"),
  fence: fixtureFence({ openId: "e".repeat(32) }),
};
