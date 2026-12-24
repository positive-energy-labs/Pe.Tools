import type { DocumentInfo } from "@pe/host-contracts/pe-revit-contract";
import { DOCUMENT_IDENTITY_AUTHORITY } from "@pe/host-contracts/contracts";
import { openPlanSchema } from "@pe/host-contracts/agent";
import { RevitTransport, type StepContribution } from "@pe/host-core";
import { Effect, Layer, Stream } from "effect";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { openRevit, sessionCensus, type SdkReply } from "../../../tests/isolated-home/fake-sdk.ts";
import type { AttachmentRead } from "../src/machine.ts";
import { errorOf, sdkHost } from "./sdk-host.ts";

const revit = { id: "sdk-open", pid: 4242, processStartUtc: "2026-12-24T09:00:00.000Z" };
const into = { session: { id: revit.id } };
const where = "Revit 2026 (sdk-open)";
const front = (documents: readonly DocumentInfo[] = []) => {
  const row = openRevit(revit, documents);
  return { ...row, shape: { ...row.shape, posture: "foreground" as const } };
};
const PROJECT = "11111111-2222-3333-4444-555555555555";
const MODEL = "66666666-7777-8888-9999-000000000000";
const cloud = `cld://US/{${PROJECT}}Riverside/{${MODEL}}Cloud%20tower%.rvt`;
const openDocument = (over: Partial<DocumentInfo>): DocumentInfo => ({
  centralFreshnessAtObservation: null,
  centralPath: null,
  changeRevision: 1,
  fence: { incarnationId: "inc-1", keyEpoch: 1, openId: "open-1" },
  hosts: null,
  isActive: true,
  isCloud: false,
  isDetached: false,
  isFamily: false,
  isWorkshared: false,
  key: "doc-1" as DocumentInfo["key"],
  kind: "project",
  modelGuid: null,
  observedAtUtc: "2026-12-24T10:00:00.000Z",
  openId: "open-1",
  path: null,
  persistence: null,
  projectGuid: null,
  region: null,
  source: "doc-1" as DocumentInfo["source"],
  stamp: { isModified: false, saves: 1 },
  supportedActions: null,
  title: "Tower",
  window: null,
  ...over,
});

const opened: SdkReply = { result: { state: "ok", document: null } };
async function world(documents: readonly DocumentInfo[] = []) {
  const h = await sdkHost({
    "session list": sessionCensus([front(documents)]),
    "doc open": opened,
  });
  const file = join(h.dir, "Tower.rvt");
  writeFileSync(file, "a model");
  const opens = () => h.sdk.asked().filter((line) => line.startsWith("doc open"));
  const plan = async (input: object) => {
    const receipt = await h.run("instances.plan-open", { into, copy: false, ...input });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    return openPlanSchema.parse("result" in receipt ? receipt.result : null);
  };
  const open = (input: object) => h.run("instances.open", { into, copy: false, ...input });
  return { ...h, file, opens, plan, open };
}
const flags = (line: string) =>
  ["--detach", "--unsynced keep", "--unsynced discard", "--upgrade", "--links refuse"].filter(
    (flag) => line.includes(flag),
  );

describe("opening says what it will do, then does exactly that", () => {
  test.each([
    [
      "attached",
      { detach: false },
      [],
      /if it is the central itself, Revit opens the central directly and makes no local copy/,
    ],
    [
      "detached",
      { detach: true },
      ["--detach"],
      /a detached copy of .* so nothing done there can be synchronized back/,
    ],
    [
      "linked files required",
      { links: "refuse" },
      ["--links refuse"],
      /refused if a linked file is missing/,
    ],
    ["upgraded", { upgrade: true }, ["--upgrade"], /saving makes that permanent/],
  ])("a local file, %s", async (_name, options, sent, says) => {
    const h = await world();
    const plan = await h.plan({ source: h.file, ...options });
    expect(h.opens()).toEqual([]);
    expect(plan.says).toMatch(says);
    expect(plan.says).toContain(`${h.file} in ${where}`);
    const receipt = await h.open({ source: h.file, ...options, plan: plan.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(receipt).toMatchObject({ result: { plan } });
    expect(receipt.steps.at(-1)?.input).toMatchObject({ says: plan.says });
    expect(h.opens()).toHaveLength(1);
    expect(h.opens()[0]).toContain(`doc open ${h.file} --id ${revit.id}`);
    expect(flags(h.opens()[0]!)).toEqual(sent);
  });

  test.each([
    ["keep", /Opens this computer's copy of the cloud model Cloud tower%\.rvt .* keeps any work/],
    ["discard", /^Drops any work .* Cloud tower%\.rvt .* the dropped work cannot be recovered\.$/],
  ])("a cloud model, %s", async (unsynced, says) => {
    const h = await world();
    const plan = await h.plan({ source: cloud, unsynced });
    expect(plan.says).toMatch(says);
    const receipt = await h.open({ source: cloud, unsynced, plan: plan.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(flags(h.opens()[0]!)).toEqual([`--unsynced ${unsynced}`]);
  });

  test("a cloud model without a choice is refused in words that explain both", async () => {
    const h = await world();
    for (const key of ["instances.plan-open", "instances.open"]) {
      const refused = h.run(key, { into, copy: false, source: cloud });
      await expect(refused).rejects.toMatchObject({ problem: "open.unsynced" });
      await expect(refused).rejects.toThrow(/"keep" opens .* "discard" drops that work/);
    }
    await expect(h.open({ source: cloud, unsynced: "keep", detach: true })).rejects.toMatchObject({
      problem: "open.cloud",
    });
    await expect(h.open({ source: h.file, unsynced: "keep" })).rejects.toMatchObject({
      problem: "open.local",
    });
    expect(h.opens()).toEqual([]);
  });

  test("a plan that changed since it was shown opens nothing and says the new one", async () => {
    const h = await world();
    const other = join(h.dir, "elsewhere", "Tower.rvt");
    mkdirSync(join(h.dir, "elsewhere"));
    writeFileSync(other, "another model");
    const recent = (path: string) =>
      writeFileSync(
        join(h.dir, "recents.json"),
        JSON.stringify([
          {
            title: "Tower",
            path,
            isCloud: false,
            region: null,
            projectGuid: null,
            modelGuid: null,
            year: 2026,
            savedYear: 2026,
            rank: 1,
          },
        ]),
      );
    const input = { source: "recent:Tower", detach: true };
    recent(h.file);
    const shown = await h.plan(input);
    expect(shown.says).toContain(h.file);
    recent(other);
    const now = await h.plan(input);
    expect(now.says).toContain(other);
    const refused = h.open({ ...input, plan: shown.id });
    await expect(refused).rejects.toMatchObject({ problem: "open.plan-changed" });
    await expect(refused).rejects.toThrow(now.says);
    await expect(h.open({ ...input, detach: false, plan: now.id })).rejects.toMatchObject({
      problem: "open.plan-changed",
    });
    expect(h.opens()).toEqual([]);
    const receipt = await h.open({ ...input, plan: now.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(h.opens()[0]).toContain(`doc open ${other} `);
  });

  test("a model already open there, or not on disk, is refused before Revit is asked", async () => {
    const h = await world();
    const missing = join(h.dir, "Gone.rvt");
    await expect(h.open({ source: missing })).rejects.toMatchObject({ problem: "open.missing" });
    const docs = [openDocument({ path: h.file })];
    h.sdk.say({
      replies: { "session list": sessionCensus([front(docs)]), "doc open": opened },
    });
    await expect(h.open({ source: h.file })).rejects.toThrow(`Tower is already open in ${where}`);
    h.sdk.say({
      replies: {
        "session list": sessionCensus([
          front([openDocument({ isCloud: true, projectGuid: PROJECT, modelGuid: MODEL })]),
        ]),
        "doc open": opened,
      },
    });
    await expect(h.open({ source: cloud, unsynced: "discard" })).rejects.toMatchObject({
      problem: "open.already-open",
    });
    expect(h.opens()).toEqual([]);
  });

  test.each([true, false])("a copy, workshared %s", async (workshared) => {
    const argv: string[][] = [];
    let started: ReturnType<typeof openRevit> | null = null;
    let copy = { path: "", sha256: "" };
    const step: StepContribution = {
      kind: "pe-revit-cli",
      dispatch: ({ input }) =>
        Effect.sync(() => {
          const sent = input as { argv: string[]; copy?: typeof copy };
          argv.push(sent.argv);
          if (sent.argv[0] === "session") {
            copy = sent.copy!;
            started = openRevit({ ...revit, id: sent.argv[sent.argv.indexOf("--id") + 1]! }, []);
            h.sdk.say({ replies: { "session list": sessionCensus([started]) } });
            return { kind: "succeeded", result: { id: started.id, session: started } };
          }
          const document = openDocument({
            path: workshared ? null : copy.path,
            centralPath: workshared ? "" : null,
            isDetached: workshared,
            isWorkshared: workshared,
          });
          h.sdk.say({
            replies: {
              "session list": sessionCensus([started]),
              "doc list": { result: { state: "ok", documents: [document] } },
            },
          });
          return {
            kind: "succeeded",
            result: {
              exitCode: 0,
              resolved: { ...revit, id: started!.id },
              result: {
                state: "ok",
                document: { ...document, central: workshared ? "detached" : null },
              },
            },
          };
        }),
      opState: () => Effect.die("unused"),
      cancel: () => Effect.void,
    };
    const bridge = {
      sessionId: "bridge-open",
      process: {
        id: revit.pid,
        startUtcUnixMs: Date.parse(revit.processStartUtc),
        instanceId: "inc-1",
      },
      year: 2026,
      sdkSessionId: revit.id,
      buildStamp: "test",
      selector: { lane: "dev", serviceName: null, sourceRoot: null, installedRoot: null },
    } as const;
    const transport = Layer.succeed(
      RevitTransport,
      RevitTransport.of({
        roster: Stream.succeed({ sessions: [bridge], complete: true as const }).pipe(
          Stream.concat(Stream.never),
        ),
        events: () =>
          Stream.succeed(JSON.stringify({ incarnationId: "inc-1", seq: 1, documents: [] })).pipe(
            Stream.concat(Stream.never),
          ),
        exchange: (_session, request) =>
          Effect.sync(() => {
            const { requestId, key } = JSON.parse(request.body || "{}");
            return {
              status: 200,
              body: new TextEncoder().encode(
                JSON.stringify({
                  requestId,
                  key,
                  verdict: "ok",
                  result: { path: copy.path, sha256: copy.sha256, workshared },
                }),
              ),
            };
          }),
      }),
    );
    const h = await sdkHost(
      { "session list": sessionCensus([]) },
      {
        step,
        transport,
        attachments: () =>
          started
            ? [
                {
                  session: bridge.sessionId,
                  pid: revit.pid,
                  processStartUtcUnixMs: Date.parse(revit.processStartUtc),
                  documents: [],
                  documentIdentity: DOCUMENT_IDENTITY_AUTHORITY,
                } as unknown as AttachmentRead,
              ]
            : [],
      },
    );
    const source = join(h.dir, "Tower.rvt");
    writeFileSync(source, "a model");
    const input = {
      source,
      copy: true,
      into: { start: { year: "2026", owner: "pea", addins: "off" } },
    };
    const planned = await h.run("instances.plan-open", input);
    const plan = openPlanSchema.parse("result" in planned ? planned.result : null);
    expect(argv).toEqual([]);
    expect(plan.says).toBe(
      `Copies ${source} and opens that copy in a new background Revit 2026, detached if Revit then finds it is workshared, so nothing can be synchronized back and the original is not changed.`,
    );
    const receipt = await h.run("instances.open", { ...input, plan: plan.id });
    expect(receipt.state, errorOf(receipt)).toBe("succeeded");
    expect(receipt).toMatchObject({ result: { plan, detached: workshared, document: {} } });
    const sent = argv.at(-1)!;
    expect(sent.slice(0, 3)).toEqual(["doc", "open", copy.path]);
    expect(sent.includes("--detach")).toBe(workshared);
    expect(readFileSync(source, "utf8")).toBe("a model");
  });
});
