import { claimsPeHttpPath } from "../src/plugin.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { reveal } from "@pe/host-contracts/credential-read";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { IN_PROC_BASE_URL } from "@pe/host-core";
import { openPeDb, applyEmbeddedMigrations, PE_DB_MIGRATIONS } from "@pe/host-internal/sqlite";
import { RevitAgentClient } from "@positive-energy/sdk-client/client";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { archiveSource } from "../scripts/stage-source.ts";
import { peaIndex } from "@pe/mcps";
import { requestSchema, typescript } from "../src/runs/bridge.ts";
import { makeRunner } from "../src/runs/runner.ts";
import { sourceSlice } from "../src/runs/source.ts";
import { bootHost, jsonReply } from "./action-host.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function temp() {
  const path = mkdtempSync(join(tmpdir(), "pe-warm-"));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
const caller = {
  requestId: randomUUID(),
  caller: { kind: "human", via: "local" },
  readOnly: false,
} as const;
const sdk = resolve(import.meta.dirname, "../dist/sdk");
function fixture() {
  const folder = temp();
  const db = openPeDb(join(folder, "pe.db"));
  const observed = new DatabaseSync(db.path, { readOnly: true });
  const operator = new RevitAgentClient({
    cliBinary: "dotnet",
    cliPrefixArgs: ["tool", "run", "pe-sdk", "--"],
  });
  const pipeName = "pe-sdk-runs-" + randomUUID();
  const runner = makeRunner(db, sdk, {
    operator,
    pipe: async () => operator.forPipe(pipeName, "Pe.Tools"),
  });
  cleanup.push(async () => {
    await runner.close();
    await operator.close(20);
    observed.close();
    db.close();
  });
  const run = (source: string, options: Record<string, unknown> = {}) =>
    runner.start(requestSchema.parse({ language: "ts", source, ...options }), caller);
  return { run, runner, observed, operator, pipeName };
}
const ping = `import {revit} from "@pe/revit";
import {place} from "@pe/sdk";
export default async (input:number)=>({pid:process.pid,server:(await revit().servePing()).pid,input,place:typeof place.publishPage})`;
test("every SDK member in find dispatches through the run bridge", () => {
  const members = peaIndex.symbols.filter((s) => s.lang === "sdk-client");
  expect(members.length).toBeGreaterThan(0);
  for (const { id, name } of members) {
    const source = typescript(requestSchema.parse({ language: "ts", member: id }));
    expect(source).toContain("revit()." + name.split(".").at(-1) + "(input)");
  }
});

test("warm OS process and one serve PID, persisted static imports and calls", async () => {
  const { run, observed, operator } = fixture();
  const server = (await operator.servePing()).pid;
  const began = performance.now();
  const cold = await run(ping, { input: 1 }).result;
  const coldMs = Math.round((performance.now() - began) * 10) / 10;
  expect(cold.status, cold.error).toBe("succeeded");
  const pid = (cold.result as { pid: number }).pid;
  expect(pid).not.toBe(process.pid);
  const times: number[] = [];
  for (let i = 0; i < 9; i++) {
    const before = performance.now();
    const warm = await run(ping, { input: i }).result;
    times.push(Math.round((performance.now() - before) * 10) / 10);
    expect(warm.result).toEqual({ pid, server, input: i, place: "function" });
    const row = observed.prepare("SELECT receipt_json FROM run WHERE id=?").get(warm.runId)!;
    expect(JSON.parse(String(row.receipt_json))).toMatchObject({
      status: "succeeded",
      invokedCalls: ["servePing"],
      imports: ["@pe/revit", "@pe/sdk"],
    });
  }
  console.log("cold ms", coldMs, "warm ms", times.join(","), "serve", server, "worker", pid);
  expect(times.sort((a, b) => a - b)[4]).toBeLessThan(coldMs);
});
test("permission model enforces fs, child and worker denials", async () => {
  const { run } = fixture();
  const answer = await run(
    `
    import {spawnSync} from "node:child_process";
    import {Worker} from "node:worker_threads";
    import {readFileSync} from "node:fs";
    export default (path:string)=>[!!process.permission,...[
      ()=>spawnSync(process.execPath,["--version"]),
      ()=>new Worker("",{eval:true}),
      ()=>readFileSync(path)
    ].map(f=>{try{f();return "allowed"}catch(e){return e.code}})]`,
    { input: import.meta.filename },
  ).result;
  expect(answer.result, answer.error).toEqual([true, ...Array(3).fill("ERR_ACCESS_DENIED")]);
});
test("real pe-sdk serve dispatch observes the committed claim, then Stop cancels it and spares serve", async () => {
  const { run, observed, runner, operator, pipeName } = fixture();
  const pid = (await operator.servePing()).pid;
  const sockets = new Set<Socket>();
  const frames: {
    method: string;
    params: { requestId: string; input?: unknown };
    claim?: unknown;
  }[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    createInterface({ input: socket }).on("line", (line) => {
      const frame = JSON.parse(line);
      const claim = observed
        .prepare("SELECT state FROM run_step WHERE request_id=?")
        .get(frame.params.requestId);
      frames.push({ ...frame, claim });
    });
  });
  const path =
    process.platform === "win32"
      ? "\\\\.\\pipe\\" + pipeName
      : join(tmpdir(), "CoreFxPipe_" + pipeName);
  server.listen(path);
  await once(server, "listening");
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const first = (await run("export default process.pid").result).result as number;
  const job = run(
    'import {revit} from "@pe/revit"; export default async()=>revit.runCsharp({source:"Result(1);"})',
  );
  const id = job.runId + ":1";
  await expect.poll(() => frames.length).toBe(1);
  expect(frames[0]).toMatchObject({
    method: "ops.invoke",
    params: { requestId: id, input: { mode: "read" } },
    claim: { state: "dispatched" },
  });
  expect(runner.get(job.runId)?.childRunIds).toEqual([id]);
  const start = performance.now();
  runner.cancel(job.runId);
  expect((await job.result).status).toBe("cancelled");
  await expect.poll(() => frames[1]?.method, { interval: 5 }).toBe("ops.cancel");
  expect(frames[1]!.params.requestId).toBe(id);
  console.log("Stop to cancel observed ms", performance.now() - start);
  expect((await operator.servePing()).pid).toBe(pid);
  const next = await run(ping).result;
  expect(next.result).toMatchObject({ server: pid });
  expect((next.result as { pid: number }).pid).not.toBe(first);
  const preview = (independent: boolean) =>
    run(
      `import {revit} from "@pe/revit";
  export default async()=>{
    const r=revit();
    const first=r.runCsharp({source:"Result(1);",mode:"preview"});
    const second=await r.runCsharp({source:"Result(2);",mode:"preview",independent:${independent}});
    return await first;
  }`,
      {
        mode: "preview",
        expectedFence: {
          documentKeyId: "doc",
          openIncarnationId: "open",
          openSequence: 1,
          revisionSequence: 1,
        },
      },
    );
  const blocked = await preview(false).result;
  expect(blocked.error).toContain("Second preview");
  const accepted = preview(true);
  await expect
    .poll(
      () =>
        frames.filter(
          (f) => f.method === "ops.invoke" && f.params.requestId.startsWith(accepted.runId),
        ).length,
    )
    .toBe(2);
  expect(
    frames.find((frame) => frame.params.requestId === accepted.runId + ":2")?.params,
  ).toMatchObject({ expectedFence: { documentKeyId: "doc" } });
  runner.cancel(accepted.runId);
  await accepted.result;
  const direct = runner.start(
    requestSchema.parse({ language: "cs", member: "cs:Pe.Example.Read", input: { fixture: true } }),
    caller,
  );
  await expect
    .poll(() => frames.find((frame) => frame.params.requestId === direct.runId + ":1"))
    .toMatchObject({
      method: "ops.invoke",
      params: {
        opName: "pe.run",
        input: { member: "cs:Pe.Example.Read", mode: "read", input: { fixture: true } },
      },
    });
  runner.cancel(direct.runId);
  expect((await direct.result).status).toBe("cancelled");
  const timed = run(
    'import {revit} from "@pe/revit"; export default async()=>revit.runCsharp({source:"Result(1);"})',
    { timeoutMs: 650 },
  );
  expect((await timed.result).status).toBe("timed_out");
  await expect
    .poll(() =>
      frames.some((f) => f.method === "ops.cancel" && f.params.requestId === timed.runId + ":1"),
    )
    .toBe(true);
});
test("read and preview cannot elevate child mode, including raw SDK and Host calls", async () => {
  const { run } = fixture();
  for (const [mode, code] of [
    ["read", 'revit.runCsharp({source:"x",mode:"preview"})'],
    ["preview", 'revit.runCsharp({member:"cs:A.B",mode:"commit"})'],
    ["read", "revit().saveDocument({})"],
    ["read", 'revit().invokeOp({opName:"pe.run",input:{mode:"commit"}})'],
    ["read", "place.publishPage({})"],
  ]) {
    const answer = await run(
      `import {revit} from "@pe/revit"; import {place} from "@pe/sdk"; export default async()=>${code}`,
      { mode },
    ).result;
    expect(answer.error).toMatch(/parent mode|require commit/);
  }
});
test("recycles crashed and unresponsive children", async () => {
  const { run } = fixture();
  expect((await run("process.exit(7)").result).status).toBe("failed");
  expect((await run("while(true){}", { timeoutMs: 150 }).result).status).toBe("timed_out");
  expect((await run("export default 42").result).result).toBe(42);
});
test("10 MiB round trip uses verified JSON handles", async () => {
  const { run } = fixture();
  const data = { text: "a".repeat(10 * 1024 * 1024) };
  const reply = await run("export default input=>input", { input: data }).result;
  const bytes = Buffer.from(JSON.stringify(data));
  expect(reply.result, reply.error).toEqual({
    artifactPath: expect.any(String),
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(
    readFileSync((reply.result as { artifactPath: string }).artifactPath, "utf8") ===
      bytes.toString(),
  ).toBe(true);
  const read = await run(
    'import {readArtifact} from "@pe/sdk"; export default handle=>readArtifact(handle).text.length',
    { input: reply.result },
  ).result;
  expect(read.result, read.error).toBe(data.text.length);
});
test("Host admission, runs, public Page types and real Page publication", async () => {
  const host = await bootHost({ exchange: () => jsonReply({}) });
  cleanup.push(host.close);
  const get = (path: string, readOnly = true) =>
    host.inProc.fetch({ ...caller, readOnly })(IN_PROC_BASE_URL + path);
  const post = (body: unknown, readOnly = true, path = "/runs") =>
    host.inProc.fetch({ ...caller, readOnly })(IN_PROC_BASE_URL + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const path of ["/runs", "/runs/source", "/runs/x/cancel", "/pe.d.ts"])
    expect(claimsPeHttpPath(path)).toBe(true);
  const types = await fetch(host.baseUrl + "/pe.d.ts", {
    headers: { [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName },
  });
  expect(types.status).toBe(200);
  const declarations = await types.text();
  expect(declarations).toContain("interface PePage");
  const dir = temp();
  writeFileSync(join(dir, "pe.d.ts"), declarations);
  writeFileSync(
    join(dir, "page.ts"),
    `import {revit} from "@pe/revit";
    import {place} from "@pe/sdk";
    const count:number|undefined=(await pe.run<number>({member:"ts:@pe/ducts#hashCanonical",language:"ts"})).result;
    const url:string=(await place.publishPage({slug:"sample",title:"Sample",html:"<p>Text</p>"})).openUrl;
    const docs=await revit().listDocs();
    await revit.runCsharp({source:"Result(1);",expectedFence:docs.documents[0].fence});
    window.pe.followReading("flow",()=>{});`,
  );
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ extends: join(sdk, "tsconfig.json"), files: ["page.ts", "pe.d.ts"] }),
  );
  execFileSync(
    process.execPath,
    [resolve(import.meta.dirname, "../../../node_modules/tsrs/bin/tsrs"), "-p", dir],
    { stdio: "inherit" },
  );
  const token = mintContext({ kind: "human", via: "cli" });
  cleanup.push(() => retireContext(token));
  const live = await fetch(host.baseUrl + "/runs", {
    method: "POST",
    headers: {
      [HOST_RUNTIME_SERVICE_HEADER]: host.serviceName,
      [HOST_CONTEXT_HEADER]: reveal(token),
      "content-type": "application/json",
    },
    body: JSON.stringify({ language: "ts", source: "export const result = 21*2" }),
  });
  expect(await live.json()).toMatchObject({ status: "succeeded", result: 42 });
  for (const language of ["cs", "ts"]) {
    const denied = await post({ source: "throw 1", language, mode: "read" });
    expect(denied.status, await denied.text()).toBe(403);
  }
  const member = await post({
    member: "ts:@pe/ducts#hashCanonical",
    language: "ts",
    input: { hello: "test" },
  });
  expect(member.status).toBe(200);
  expect(await member.json()).toMatchObject({
    status: "succeeded",
    result: "9bc3f7c4bc0d0e6b",
  });
  const slug = "warm-" + randomUUID();
  const published = await post(
    {
      language: "ts",
      mode: "commit",
      source: `import {place} from "@pe/sdk"; export default ()=>place.publishPage({slug:"${slug}",title:"Warm",html:"<!doctype html><html><head><title>Warm</title></head><body>Warm Page</body></html>"})`,
    },
    false,
  );
  const receipt = await published.json();
  expect(receipt).toMatchObject({ status: "succeeded", result: { ok: true, slug } });
  expect(readFileSync(join(host.userHome, "Pages", slug, "index.html"), "utf8")).toContain(
    "Warm Page",
  );
  expect(await (await get("/runs/" + receipt.runId)).json()).toMatchObject({
    runId: receipt.runId,
  });
  expect(await (await get("/runs")).json()).toContainEqual(
    expect.objectContaining({ runId: receipt.runId }),
  );
  expect((await get("/runs/source?ref=ts/apps/host/src/app.ts:2")).status).toBe(200);
  const spin = post({ language: "ts", source: "while(true){}", timeoutMs: 5000 }, false);
  let current: string | undefined;
  await expect
    .poll(async () => {
      current = (await (await get("/runs")).json()).find(
        (r: { status: string }) => r.status === "running",
      )?.runId;
      return current;
    })
    .toBeTruthy();
  expect((await post({}, true, "/runs/" + current + "/cancel")).status).toBe(403);
  expect((await post({}, false, "/runs/" + current + "/cancel")).status).toBe(200);
  expect(await (await spin).json()).toMatchObject({ status: "cancelled" });
});
test("stamped archive is slim, source only, lazy, and bound to the build", async () => {
  const root = temp();
  const repo = resolve(import.meta.dirname, "../../../..");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const { archive } = await archiveSource(repo, root, commit);
  console.log("archive bytes", statSync(archive).size);
  expect(statSync(archive).size).toBeLessThanOrEqual(2500000);
  const ref = "dotnet/Pe.Shared.HostContracts/Run/RunContracts.cs:36";
  const slice = await sourceSlice(ref, root, commit);
  expect(slice.source).toContain("record RunRequest");
  expect(slice.source.split("\n").length).toBeLessThanOrEqual(51);
  await expect(sourceSlice(ref, root, "0".repeat(40))).rejects.toThrow();
  await expect(sourceSlice("ts/../../secrets.ts:5", root, commit)).rejects.toThrow();
  await expect(sourceSlice("ts/apps/host/tests/action-host.ts:5", root, commit)).rejects.toThrow();
});
test("adding Run tables preserves the previous database and receipt after reopening", () => {
  const path = join(temp(), "pe.db");
  const old = new DatabaseSync(path);
  applyEmbeddedMigrations(old, PE_DB_MIGRATIONS.slice(0, 1));
  old.exec("CREATE TABLE sentinel (value INTEGER); INSERT INTO sentinel VALUES (7)");
  old.close();
  const db = openPeDb(path);
  expect(db.reset()).toBeNull();
  expect(db.raw.prepare("SELECT * FROM sentinel").get()).toEqual({ value: 7 });
  db.raw.exec(`INSERT INTO run VALUES ('unfinished',1,'running','{"status":"running"}');
    INSERT INTO run_step VALUES ('unfinished:1','unfinished','runCsharp','dispatched',1)`);
  db.close();
  const next = openPeDb(path);
  const operator = new RevitAgentClient();
  const runner = makeRunner(next, sdk, { operator, pipe: async () => operator.forPipe("unused") });
  expect(runner.get("unfinished")?.status).toBe("unknown");
  expect(next.raw.prepare("SELECT state FROM run_step").get()).toEqual({ state: "unknown" });
  next.close();
});

test("a queued Stop is immediate and a V8 heap failure leaves serve alive", async () => {
  const { run, runner, operator } = fixture();
  const server = (await operator.servePing()).pid;
  const first = run('import {revit} from "@pe/revit"; await revit().servePing(); while(true){}', {
    timeoutMs: 4000,
  });
  await expect.poll(() => runner.get(first.runId)?.invokedCalls).toEqual(["servePing"]);
  const queued = run("throw Error('must never start')");
  runner.cancel(queued.runId);
  expect((await queued.result).status).toBe("cancelled");
  expect(runner.get(first.runId)?.status).toBe("running");
  runner.cancel(first.runId);
  await first.result;
  const oom = await run("const data=[]; while(true) data.push(new Array(500000).fill(42));", {
    timeoutMs: 8000,
  }).result;
  expect(oom.error).toContain("worker exited");
  expect((await run(ping).result).result).toMatchObject({ server });
});
