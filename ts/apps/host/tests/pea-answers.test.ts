import { runWork, runHost, runAction } from "./run-helpers.ts";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { bootHost, DOC_KEY, jsonReply, openMcpSession, rawHttp } from "./action-host.ts";

async function open(setupHomes?: (homes: { userHome: string; firmHome: string }) => void) {
  let pods = "";
  const host = await bootHost({
    setupHomes: (homes) => {
      pods = join(homes.userHome, "Pods");
      setupHomes?.(homes);
    },
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-answers",
          turn: "turn-answers",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
    exchange: (_session, request) => {
      const { requestId, key } = JSON.parse(request.body || "{}");
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  onTestFinished(() => host.close());
  await host.waitForMachineAttachment();
  const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
  return { host, pea, pods };
}

test("find zooms from live documents to built-ins, cards and a checked source slice", async () => {
  const { pea } = await open();
  const map = await pea.callTool("find", {});
  expect(map.parsed, map.text).toMatchObject({
    machine: { documents: expect.arrayContaining([expect.objectContaining({ key: DOC_KEY })]) },
    map: expect.stringContaining("revit.sessions"),
  });
  const result = await pea.callTool("find", { query: "list sessions" });
  expect(result.text).toContain("listSessions");
  const card = await pea.callTool("find", { card: "revit.sessions" });
  expect(card.text).toContain("listSessions");
  const src = await pea.callTool("find", { source: "ts/apps/host/src/app.ts:1" });
  expect(src.parsed, src.text).toMatchObject({
    commit: map.parsed.commit,
    source: expect.stringContaining("import"),
  });
  expect((await pea.callTool("find", { source: "ts/../etc/passwd:1" })).isError).toBe(true);
}, 60000);
test("a read run returns local refusal guidance when an operation tries to mutate", async () => {
  const { pea } = await open();
  const read = (key: string) =>
    pea.callTool("run", {
      source:
        'import {host} from "@pe/sdk"; export default key=>host("operation.call",{body:{key,request:{}}})',
      input: key,
    });
  const healthy = await read("host.status");
  expect(healthy.parsed, healthy.text).toMatchObject({ status: "succeeded" });
  const denied = await read("pod.jobs.run");
  expect(denied.parsed, denied.text).toMatchObject({
    status: "failed",
    refusals: [{ code: "operation.mutation", next: { kind: "again" } }],
  });
});
test("Pea reads named model history and distinguishes an unknown document", async () => {
  const { pea } = await open();
  const history = (document: string) =>
    runHost(pea, "reads.value", { body: { read: "shell.timeline", args: { document } } });
  expect((await history(DOC_KEY)).text).toContain("No sync history yet for this model");
  expect((await history("doc-never-seen")).text).toContain(
    "recorded nothing under this documentKey",
  );
}, 60000);
test("an edited, half-written, added or removed Pod shows in the next read", async () => {
  const { host, pea, pods } = await open();
  const write = (id: string, text: string) => {
    mkdirSync(join(pods, id), { recursive: true });
    writeFileSync(join(pods, id, "pod.json"), text);
  };
  const manifest = (id: string, ...cells: string[]) =>
    JSON.stringify({
      id,
      name: id,
      cells: Object.fromEntries(
        cells.map((cell) => [
          cell,
          { home: "work", per: "subject", domain: { kind: "number", unit: "mm" } },
        ]),
      ),
    });
  const cells = async (id: string) => {
    const { parsed, text } = await runWork(pea, id);
    const doc = (parsed as { result?: { doc?: object } } | null)?.result?.doc;
    return doc ? Object.keys(doc).sort() : text;
  };
  await cells("fans");

  write("hydro", manifest("hydro", "length"));
  write("steam", manifest("steam", "length"));
  expect(await cells("hydro")).toContain("length");
  write("hydro", manifest("hydro", "length", "depth"));
  expect(await cells("hydro")).toEqual(expect.arrayContaining(["depth", "length"]));

  write("hydro", manifest("hydro", "length", "depth", "width").slice(0, -20));
  expect(await cells("hydro")).toEqual(expect.arrayContaining(["depth", "length"]));
  expect(await cells("steam")).toContain("length");
  write("hydro", manifest("hydro", "width"));
  const page = await rawHttp(`${host.baseUrl}/pe/route-state/hydro?target=${DOC_KEY}`);
  expect(Object.keys(JSON.parse(page.text).doc)).toContain("width");

  renameSync(join(pods, "hydro"), join(pods, "..", "hydro-gone"));
  expect(String(await cells("hydro"))).toContain("hydro");
  expect(await cells("steam")).toContain("length");

  const pageFile = join(pods, "steam", "pages", "main", "index.html");
  mkdirSync(join(pods, "steam", "pages", "main"), { recursive: true });
  writeFileSync(pageFile, "<!doctype html><title>Before Page</title><h1>before</h1>");
  write("steam", manifest("steam", "length", "flow"));
  const findPage = () => pea.callTool("find", { card: "page:@steam/pages/main" });
  expect((await findPage()).text).toContain("Before Page");
  writeFileSync(pageFile, "<!doctype html><title>After Page Edit</title><h1>after-page-edit</h1>");
  expect((await findPage()).text).toContain("After Page Edit");
  expect((await pea.callTool("find", { card: "page:@steam/pages/main" })).text).toContain(
    "<h1>after-page-edit</h1>",
  );
}, 60_000);

test("find omits bytesBase64 for skills and text members, and keeps it for binary members", async () => {
  const { pea, pods } = await open();
  const podDir = join(pods, "member-kinds");
  mkdirSync(podDir, { recursive: true });
  writeFileSync(join(podDir, "pod.json"), JSON.stringify({ id: "member-kinds", name: "Members" }));
  writeFileSync(join(podDir, "notes.json"), JSON.stringify({ note: "Static pressure method" }));
  writeFileSync(join(podDir, "notes.md"), "# Duct notes\nStatic pressure method.\n");
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01]);
  writeFileSync(join(podDir, "blob.bin"), binary);

  const skill = await pea.callTool("find", { card: "skill:general/calc-duct-pressure-drop" });
  expect(skill.isError).toBe(false);
  expect(skill.text.length).toBeLessThan(20_000);
  expect(skill.parsed).not.toHaveProperty("bytesBase64");

  const jsonMember = await pea.callTool("find", { card: "member:@member-kinds/notes.json" });
  expect(jsonMember.text).toContain("Static pressure method");
  expect(jsonMember.parsed).not.toHaveProperty("bytesBase64");

  const textMember = await pea.callTool("find", { card: "member:@member-kinds/notes.md" });
  expect(textMember.text).toContain("Static pressure method");
  expect(textMember.parsed).not.toHaveProperty("bytesBase64");
  const binMember = await pea.callTool("find", { card: "member:@member-kinds/blob.bin" });
  expect(binMember.parsed).toMatchObject({ bytesBase64: binary.toString("base64") });
}, 60_000);

test("a personal skill is found and read, and a broken neighbor is named without hiding it", async () => {
  const body =
    "---\nname: office\ndescription: Office duct tagging rules.\n---\n\nTag every riser.\n";
  const { pea } = await open(({ userHome }) => {
    mkdirSync(join(userHome, "Skills", "office"), { recursive: true });
    writeFileSync(join(userHome, "Skills", "office", "SKILL.md"), body);
    mkdirSync(join(userHome, "Skills", "empty"));
  });
  const key = "skill:@skills/skills/office";
  const found = await pea.callTool("find", { query: "office duct tagging" });
  expect(found.parsed.pods, found.text).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: key })]),
  );
  expect(found.parsed).toMatchObject({
    sources: { skills: { reason: expect.stringMatching(/empty: .*has no SKILL\.md/) } },
  });
  const read = await pea.callTool("find", { card: key });
  expect(read.isError, read.text).toBe(false);
  expect(read.text).toContain("Tag every riser.");
}, 60_000);

test("Pea can inspect and stop a run, reconnect and trace a Host command to its run", async () => {
  const { host, pea } = await open();
  const running = pea.callTool("run", { source: "while(true){}", timeoutMs: 15000 });
  const reconnect = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
  let id: string | undefined;
  await expect
    .poll(async () => {
      const list = await reconnect.callTool("run", { list: true });
      const row = Array.isArray(list.parsed) && list.parsed.find((r) => r.status === "running");
      id = row?.runId;
      return id;
    })
    .toBeTruthy();
  expect((await reconnect.callTool("run", { status: id })).parsed).toMatchObject({
    runId: id,
    phase: "executing",
  });
  expect((await reconnect.callTool("run", { cancel: id })).parsed).toMatchObject({
    cancelRequested: true,
  });
  expect((await running).parsed).toMatchObject({ runId: id, status: "cancelled" });
  const command = await runAction(reconnect, "findings.say", {
    subject: "UniqueId:elem-42",
    kind: "claim",
    text: "Read back",
  });
  expect(command.parsed, command.text).toMatchObject({
    status: "succeeded",
    result: { state: "succeeded", runId: command.parsed.runId },
  });
});
