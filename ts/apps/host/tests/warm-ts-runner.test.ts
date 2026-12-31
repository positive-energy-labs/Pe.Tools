import { settle } from "./settle.ts";
import { claimsPeHttpPath } from "../src/plugin.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { reveal } from "@pe/host-contracts/credential-read";
import { HOST_CONTEXT_HEADER, HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import { IN_PROC_BASE_URL } from "@pe/host-core";
import { openPeDb, applyEmbeddedMigrations, PE_DB_MIGRATIONS } from "@pe/host-internal/sqlite";
import { computeOpRequestDigest } from "@positive-energy/sdk-client/canonical-json";
import { RevitAgentClient } from "@positive-energy/sdk-client/client";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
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
function fixture(
  seed?: (db: DatabaseSync) => void,
  revitProcess?: { pid: number; startTimeUtcTicks: string },
) {
  const folder = temp();
  const db = openPeDb(join(folder, "pe.db"));
  seed?.(db.raw);
  const observed = new DatabaseSync(db.path, { readOnly: true });
  const operator = new RevitAgentClient({
    cliBinary: "dotnet",
    cliPrefixArgs: ["tool", "run", "pe-sdk", "--"],
  });
  const pipeName = "pe-sdk-runs-" + randomUUID();
  const runner = makeRunner(db, sdk, {
    operator,
    pipe: async () => ({ ...operator.forPipe(pipeName, "Pe.Tools"), revitProcess }),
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
test("Pod job receipts keep their own recovery and never displace openable runs", () => {
  const { runner, observed } = fixture((db) => {
    const insert = db.prepare(
      "INSERT INTO run (id, created_ms, status, receipt_json) VALUES (?, ?, ?, ?)",
    );
    insert.run(
      "old",
      1,
      "succeeded",
      JSON.stringify({
        runId: "old",
        language: "cs",
        mode: "read",
        startedAt: 1,
        status: "succeeded",
      }),
    );
    for (let i = 0; i < 50; i++) {
      const status = i === 0 ? "running" : "succeeded";
      insert.run(
        "pod-job:activity:" + i,
        2 + i,
        status,
        JSON.stringify({
          kind: "pod-job",
          job: "activity",
          trigger: "interval",
          incarnation: "live",
          status,
          ms: 454,
          error: null,
        }),
      );
    }
  });
  expect(runner.list().map((r) => r.runId)).toEqual(["old"]);
  expect(runner.get("old")?.language).toBe("cs");
  expect(runner.get("pod-job:activity:0")).toBeUndefined();
  expect(
    observed.prepare("SELECT status FROM run WHERE id = 'pod-job:activity:0'").get()?.status,
  ).toBe("running");
});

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
    requestSchema.parse({ language: "ts", member: "cs:Pe.Example.Read", input: { fixture: true } }),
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

const expectedResets = new WeakSet<Socket>();

async function startFakePipe(
  pipeName: string,
  onFrame: (
    frame: { id: string; method: string; params?: Record<string, unknown> },
    socket: Socket,
    reply: (result: unknown) => void,
  ) => void,
) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    const lines = createInterface({ input: socket });
    lines.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET" || !expectedResets.has(socket)) throw error;
    });
    lines.on("line", (line) => {
      const frame = JSON.parse(line) as {
        id: string;
        method: string;
        params?: Record<string, unknown>;
      };
      onFrame(frame, socket, (result) => {
        if (!socket.destroyed)
          socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
      });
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
  return path;
}

test.each([true, false])(
  "a closed pipe only reports Revit exit when the process exited (%s)",
  async (exit) => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
    cleanup.push(() => {
      child.stdin.end();
    });
    await once(child, "spawn");
    const pid = child.pid!;
    const identity = { pid, startTimeUtcTicks: "" };
    const { runner, pipeName, operator } = fixture(undefined, identity);
    const live = await operator.verifyProcess({ pid });
    expect(live.liveness).toBe("alive");
    identity.startTimeUtcTicks = live.actualStartTimeUtcTicks!;
    expect(
      (await operator.verifyProcess({ pid, expectedStartTimeUtcTicks: identity.startTimeUtcTicks }))
        .liveness,
    ).toBe("alive");
    const stopped = once(child, "exit");
    await startFakePipe(pipeName, (frame, socket) => {
      if (frame.method === "ops.invoke" && exit) {
        child.stdin.end();
        void stopped.then(() => socket.end());
      } else socket.end();
    });
    const result = await runner.start(
      requestSchema.parse({ language: "cs", source: "Result(1);" }),
      caller,
    ).result;
    expect(result).toMatchObject({ status: "unknown", effect: "unknown" });
    expect(result.error).toContain(result.runId + ":1");
    expect(result.error).toContain("outcome is unknown");
    if (exit) {
      expect(result.error).toContain("Revit closed");
      expect(result.error).toContain("Unsaved changes");
    } else {
      expect(result.error).not.toContain("Revit closed");
      expect(result.error).toContain("Check which documents are open");
      expect(child.exitCode).toBeNull();
    }
  },
);

test.runIf(process.platform === "linux")(
  "a peer closing with an unread reply resets the fixture during the next frame",
  async () => {
    const reset = Promise.withResolvers<Error>();
    const path = await startFakePipe(randomUUID(), (_frame, socket) => {
      expectedResets.add(socket);
      socket.once("error", reset.resolve);
      socket.write("unread reply\n", () => peer.destroy());
    });
    const peer = connect(path);
    cleanup.push(() => {
      peer.destroy();
    });
    peer.pause();
    peer.write('{"id":"1","method":"ops.invoke"}\n{"id":');
    await expect(reset.promise).resolves.toMatchObject({ code: "ECONNRESET", syscall: "read" });
  },
  5000,
);

test.runIf(process.platform === "linux")(
  "the real SDK client survives a Revit pipe reset with the request still unread",
  async () => {
    const { runner, operator, pipeName } = fixture();
    const pid = (await operator.servePing()).pid;
    const path = join(tmpdir(), "CoreFxPipe_" + pipeName);
    const peer = spawn("python3", [
      "-u",
      "-c",
      `
import select, socket, sys
with socket.socket(socket.AF_UNIX) as server:
    server.bind(sys.argv[1])
    server.listen()
    print("ready")
    while sys.stdin not in select.select([server, sys.stdin], [], [])[0]:
        with server.accept()[0] as conn:
            print(conn.recv(4096, socket.MSG_PEEK).decode())
`,
      path,
    ]);
    const exited = once(peer, "exit");
    cleanup.push(async () => {
      peer.stdin.end();
      await exited;
      rmSync(path, { force: true });
    });
    let requests = "";
    peer.stdout.on("data", (chunk) => {
      requests += chunk.toString();
    });
    await expect.poll(() => requests).toContain("ready");
    const result = await runner.start(
      requestSchema.parse({ language: "cs", source: "Result(1);" }),
      caller,
    ).result;
    expect(requests).toContain("ops.invoke");
    expect(result).toMatchObject({ status: "unknown", effect: "unknown" });
    expect(result.error).toContain(result.runId + ":1");
    expect(result.error).toContain("Lost contact with Revit");
    expect((await operator.servePing()).pid).toBe(pid);
  },
);

function makeEnvelope(overrides: Record<string, unknown>, params?: Record<string, unknown>) {
  const opName = String(overrides.opName ?? params?.opName ?? "pe.run");
  return {
    productId: "Pe.Tools",
    requestId: String(overrides.requestId ?? params?.requestId ?? "req"),
    opName,
    requestDigest: params
      ? computeOpRequestDigest(
          opName,
          (params.input as never) ?? null,
          (params.expectedFence as never) ?? null,
          (params.constraints as never) ?? null,
        )
      : "digest",
    verdict: "committed",
    effectKnowledge: "confirmed",
    responseAvailability: "available",
    effectClass: "documentMutating",
    admittedAtUtc: new Date().toISOString(),
    settledAtUtc: new Date().toISOString(),
    ...overrides,
  };
}

test("F1: Stop, lost reply, delayed settle reconcile committed writes with effect and runId replay prevents double writes", async () => {
  const { run, runner, pipeName } = fixture();
  let walls = 0;
  let rev = 1;
  let behavior: "hold-reply" | "drop-socket" | "delayed-settle" | "normal" = "hold-reply";
  const claims = new Map<string, Record<string, unknown>>();
  const docSummary = () => ({
    documents: [
      {
        key: {
          id: "doc-1",
          kind: "project",
          isDetached: false,
          isWorkshared: false,
          isCentral: false,
        },
        fence: {
          documentKeyId: "doc-1",
          openIncarnationId: "open-1",
          openSequence: 1,
          revisionSequence: rev,
        },
        isActive: true,
        openedAtUtc: new Date().toISOString(),
      },
    ],
  });
  await startFakePipe(pipeName, (frame, socket, reply) => {
    if (frame.method === "docs.list") return reply(docSummary());
    if (frame.method === "ops.invoke") {
      const requestId = String(frame.params?.requestId);
      if (behavior !== "normal") expectedResets.add(socket);
      if (behavior === "delayed-settle") {
        claims.set(
          requestId,
          makeEnvelope(
            {
              requestId,
              verdict: "running",
              effectKnowledge: "unknown",
              responseAvailability: "pending",
              settledAtUtc: null,
            },
            frame.params,
          ),
        );
        return;
      }
      walls++;
      rev++;
      const env = makeEnvelope(
        {
          requestId,
          result: {
            runId: requestId,
            verdict: "ok",
            mode: "commit",
            result: { walls },
            changes: { after: { basis: { key: "doc-1", revision: rev } } },
          },
        },
        frame.params,
      );
      claims.set(requestId, env);
      if (behavior === "drop-socket") {
        socket.destroy();
        return;
      }
      if (behavior === "normal") reply(env);
      return;
    }
    if (frame.method === "ops.cancel") {
      const requestId = String(frame.params?.requestId);
      const claim = claims.get(requestId);
      const settled = claim && claim.verdict !== "running" && claim.verdict !== "pending";
      return reply({
        requestId,
        productId: "Pe.Tools",
        cancelRequested: !settled,
        alreadySettled: Boolean(settled),
        currentEnvelope: claim ?? null,
      });
    }
    if (frame.method === "ops.get") {
      const requestId = String(frame.params?.requestId);
      return reply(claims.get(requestId));
    }
  });

  const csId = randomUUID();
  const csJob = runner.start(
    requestSchema.parse({
      runId: csId,
      language: "cs",
      mode: "commit",
      documentKey: "doc-1",
      source: "Wall.Create();",
    }),
    caller,
  );
  await expect.poll(() => claims.has(`${csId}:1`)).toBe(true);
  runner.cancel(csId);
  const csRes = await csJob.result;
  expect(walls).toBe(1);
  expect(csRes).toMatchObject({ status: "succeeded", verdict: "ok", effect: "confirmed" });
  expect(runner.get(csId)?.steps).toEqual([
    expect.objectContaining({ requestId: `${csId}:1`, state: "succeeded" }),
  ]);
  const csReplay = await runner.start(
    requestSchema.parse({
      runId: csId,
      language: "cs",
      mode: "commit",
      documentKey: "doc-1",
      source: "Wall.Create();",
    }),
    caller,
  ).result;
  expect(walls).toBe(1);
  expect(csReplay).toMatchObject({ runId: csId, status: "succeeded", effect: "confirmed" });

  const tsId = randomUUID();
  const tsJob = run(
    'import {revit} from "@pe/revit"; export default async()=>{ await revit.runCsharp({source:"Wall.Create();",mode:"commit"}); return "done"; }',
    { runId: tsId, mode: "commit", documentKey: "doc-1" },
  );
  await expect.poll(() => claims.has(`${tsId}:1`)).toBe(true);
  runner.cancel(tsId);
  const tsRes = await tsJob.result;
  expect(walls).toBe(2);
  expect(tsRes).toMatchObject({ status: "cancelled", verdict: "cancelled", effect: "confirmed" });
  expect(runner.get(tsId)?.steps).toEqual([
    expect.objectContaining({ requestId: `${tsId}:1`, state: "succeeded" }),
  ]);
  const tsReplay = await run(
    'import {revit} from "@pe/revit"; export default async()=>{ await revit.runCsharp({source:"Wall.Create();",mode:"commit"}); return "done"; }',
    { runId: tsId, mode: "commit", documentKey: "doc-1" },
  ).result;
  expect(walls).toBe(2);
  expect(tsReplay).toMatchObject({ runId: tsId, status: "cancelled", effect: "confirmed" });

  behavior = "drop-socket";
  const lostId = randomUUID();
  const lostRes = await runner.start(
    requestSchema.parse({
      runId: lostId,
      language: "cs",
      mode: "commit",
      documentKey: "doc-1",
      source: "Wall.Create();",
    }),
    caller,
  ).result;
  expect(walls).toBe(3);
  expect(lostRes).toMatchObject({ status: "succeeded", verdict: "ok", effect: "confirmed" });

  behavior = "delayed-settle";
  const delayedId = randomUUID();
  const delayedJob = runner.start(
    requestSchema.parse({
      runId: delayedId,
      language: "cs",
      mode: "commit",
      documentKey: "doc-1",
      source: "Wall.Create();",
    }),
    caller,
  );
  await expect.poll(() => claims.has(`${delayedId}:1`)).toBe(true);
  runner.cancel(delayedId);
  await expect.poll(() => runner.get(delayedId)?.phase).toBe("stopping");
  const waiting = run("export default 1", { timeoutMs: 300 });
  expect(runner.get(waiting.runId)).toMatchObject({ phase: "queued", waitingFor: delayedId });
  expect(await waiting.result).toMatchObject({
    status: "timed_out",
    effect: "unchanged",
    invokedCalls: [],
    error: expect.stringContaining("Nothing ran"),
  });
  expect(runner.get(delayedId)).toMatchObject({ status: "running", phase: "stopping" });
  walls++;
  rev++;
  claims.set(
    `${delayedId}:1`,
    makeEnvelope({
      requestId: `${delayedId}:1`,
      requestDigest: claims.get(`${delayedId}:1`)?.requestDigest,
      result: { runId: `${delayedId}:1`, verdict: "ok", mode: "commit", result: { walls } },
    }),
  );
  expect(await delayedJob.result).toMatchObject({ status: "succeeded", effect: "confirmed" });
  const reconciled = await runner.reconcile(delayedId);
  expect(reconciled).toMatchObject({ status: "succeeded", verdict: "ok", effect: "confirmed" });
  expect(reconciled?.steps).toEqual([
    expect.objectContaining({ requestId: `${delayedId}:1`, state: "succeeded" }),
  ]);
});

test("F2: multi-step TS run refreshes pinned revision across commit->commit and commit->read while rejecting closed/reopened docs", async () => {
  const { run, pipeName } = fixture();
  let openIncarnationId = "open-1";
  let rev = 1;
  let emitChanges = true;
  await startFakePipe(pipeName, (frame, _socket, reply) => {
    if (frame.method === "docs.list") {
      return reply({
        documents: [
          {
            key: {
              id: "doc-1",
              kind: "project",
              isDetached: false,
              isWorkshared: false,
              isCentral: false,
            },
            fence: {
              documentKeyId: "doc-1",
              openIncarnationId,
              openSequence: 1,
              revisionSequence: rev,
            },
            isActive: true,
            openedAtUtc: new Date().toISOString(),
          },
        ],
      });
    }
    if (frame.method === "ops.invoke") {
      const requestId = String(frame.params?.requestId);
      const fence = frame.params?.expectedFence as
        | {
            documentKeyId: string;
            openIncarnationId: string;
            openSequence: number;
            revisionSequence: number;
          }
        | undefined;
      const body = frame.params?.input as { mode?: string; source?: string };
      if (
        !fence ||
        fence.documentKeyId !== "doc-1" ||
        fence.openIncarnationId !== openIncarnationId ||
        fence.revisionSequence !== rev
      ) {
        return reply(
          makeEnvelope(
            {
              requestId,
              verdict: "rejected",
              effectKnowledge: "unchanged",
              result: null,
              error: {
                code: "DOC_FENCE_MISMATCH",
                message: `Expected rev=${fence?.revisionSequence} open=${fence?.openIncarnationId}, actual rev=${rev} open=${openIncarnationId}`,
                retryable: false,
              },
            },
            frame.params,
          ),
        );
      }
      if (body.mode === "commit") rev++;
      if (body.source === "reopen-after") openIncarnationId = "open-2";
      if (body.source === "external-edit-after") rev++;
      return reply(
        makeEnvelope(
          {
            requestId,
            effectKnowledge: body.mode === "commit" ? "confirmed" : "unchanged",
            result: {
              runId: requestId,
              verdict: "ok",
              mode: body.mode,
              result: { rev },
              ...(emitChanges && body.mode === "commit"
                ? { changes: { after: { basis: { key: "doc-1", revision: rev } } } }
                : {}),
            },
          },
          frame.params,
        ),
      );
    }
  });

  const twoCommits = await run(
    `import {revit} from "@pe/revit";
    export default async () => {
      const a = await revit.runCsharp({ source: "c1", mode: "commit" });
      const b = await revit.runCsharp({ source: "c2", mode: "commit" });
      const c = await revit.runCsharp({ source: "r1", mode: "read" });
      return [a.result.rev, b.result.rev, c.result.rev];
    }`,
    {
      mode: "commit",
      expectedFence: {
        documentKeyId: "doc-1",
        openIncarnationId: "open-1",
        openSequence: 1,
        revisionSequence: 1,
      },
    },
  ).result;
  expect(twoCommits.status, twoCommits.error).toBe("succeeded");
  expect(twoCommits.result).toEqual([2, 3, 3]);
  expect(twoCommits.effect).toBe("confirmed");

  emitChanges = false;
  const fallbackRefresh = await run(
    `import {revit} from "@pe/revit";
    export default async () => {
      const a = await revit.runCsharp({ source: "c3", mode: "commit" });
      const b = await revit.runCsharp({ source: "r2", mode: "read" });
      return [a.result.rev, b.result.rev];
    }`,
    { mode: "commit" },
  ).result;
  expect(fallbackRefresh.status, fallbackRefresh.error).toBe("succeeded");
  expect(fallbackRefresh.result).toEqual([4, 4]);

  emitChanges = true;
  const externalEdit = await run(
    `import {revit} from "@pe/revit";
    export default async () => {
      await revit.runCsharp({ source: "external-edit-after", mode: "read" });
      return await revit.runCsharp({ source: "c4", mode: "commit" });
    }`,
    { mode: "commit", documentKey: "doc-1" },
  ).result;
  expect(externalEdit.status).toBe("failed");
  expect(externalEdit.error).toContain("Expected rev=");

  const reopened = await run(
    `import {revit} from "@pe/revit";
    export default async () => {
      await revit.runCsharp({ source: "reopen-after", mode: "commit" });
      return await revit.runCsharp({ source: "c5", mode: "commit" });
    }`,
    { mode: "commit", documentKey: "doc-1" },
  ).result;
  expect(reopened.status).toBe("failed");
  expect(reopened.error).toContain("open=open-2");
});

test("F3: parent TS run verdict reflects failure or Stop even after a succeeded C# child", async () => {
  const { run, runner, pipeName } = fixture();
  let replies = 0;
  await startFakePipe(pipeName, (frame, _socket, reply) => {
    if (frame.method === "ops.invoke") {
      const requestId = String(frame.params?.requestId);
      replies++;
      reply(
        makeEnvelope(
          {
            requestId,
            effectKnowledge: "none",
            result: { runId: requestId, verdict: "ok", mode: "read", result: { ok: true } },
          },
          frame.params,
        ),
      );
    }
  });

  const thrown = await run(
    `import {revit} from "@pe/revit";
    export default async () => {
      await revit.runCsharp({ source: "Result(1);", mode: "read" });
      throw new Error("boom");
    }`,
  ).result;
  expect(thrown).toMatchObject({ status: "failed", verdict: "failed", failureClass: "script" });

  const stoppedJob = run(
    `import {revit} from "@pe/revit";
    export default async () => {
      await revit.runCsharp({ source: "Result(1);", mode: "read" });
      while (true) {}
    }`,
    { timeoutMs: 5000 },
  );
  await expect.poll(() => replies).toBe(2);
  await new Promise((r) => setTimeout(r, 50));
  runner.cancel(stoppedJob.runId);
  const stopped = await stoppedJob.result;
  expect(stopped).toMatchObject({
    status: "cancelled",
    verdict: "cancelled",
    failureClass: "cancelled",
  });
});

test("F8: read-only remote callers cannot read owner result/error while keeping safe metadata and own results", async () => {
  const host = await bootHost({ exchange: () => jsonReply({}) });
  cleanup.push(host.close);
  const remoteRo = {
    requestId: randomUUID(),
    caller: { kind: "human", via: "tailnet", login: "coworker" },
    readOnly: true,
  } as const;
  const postAs = (id: typeof caller | typeof remoteRo, body: unknown) =>
    host.inProc.fetch(id)(IN_PROC_BASE_URL + "/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const getAs = (id: typeof caller | typeof remoteRo, path: string) =>
    host.inProc.fetch(id)(IN_PROC_BASE_URL + path);

  const ownerOkId = randomUUID();
  const ownerOk = await (
    await postAs(caller, {
      runId: ownerOkId,
      language: "ts",
      mode: "read",
      source: 'export default () => "OWNER SECRET RESULT"',
    })
  ).json();
  expect(ownerOk).toMatchObject({
    runId: ownerOkId,
    status: "succeeded",
    verdict: "ok",
    effect: "unchanged",
    result: "OWNER SECRET RESULT",
  });

  const ownerFail = await (
    await postAs(caller, {
      language: "ts",
      mode: "read",
      source: 'export default () => { throw new Error("OWNER SECRET ERROR"); }',
    })
  ).json();
  expect(ownerFail.status).toBe("failed");

  const roDetailOk = await (await getAs(remoteRo, `/runs/${ownerOkId}`)).json();
  expect(roDetailOk).toMatchObject({
    runId: ownerOkId,
    status: "succeeded",
    verdict: "ok",
    effect: "unchanged",
  });
  expect(roDetailOk.result).toBeUndefined();
  expect(roDetailOk.error).toBeUndefined();

  const roDetailFail = await (await getAs(remoteRo, `/runs/${ownerFail.runId}`)).json();
  expect(roDetailFail).toMatchObject({
    runId: ownerFail.runId,
    status: "failed",
    verdict: "failed",
    failureClass: "script",
  });
  expect(roDetailFail.result).toBeUndefined();
  expect(roDetailFail.error).toBeUndefined();

  const roList = (await (await getAs(remoteRo, "/runs")).json()) as Record<string, unknown>[];
  const roListFail = roList.find((r) => r.runId === ownerFail.runId);
  expect(roListFail).toBeDefined();
  expect(roListFail?.error).toBeUndefined();
  expect(roListFail?.result).toBeUndefined();

  const ownerDetail = await (await getAs(caller, `/runs/${ownerOkId}`)).json();
  expect(ownerDetail.result).toBe("OWNER SECRET RESULT");

  const roOwn = await (
    await postAs(remoteRo, {
      language: "ts",
      mode: "read",
      member: "ts:@pe/ducts#hashCanonical",
      input: { hello: "test" },
    })
  ).json();
  const roOwnDetail = await (await getAs(remoteRo, `/runs/${roOwn.runId}`)).json();
  expect(roOwnDetail.result).toBe("9bc3f7c4bc0d0e6b");

  const crossReplay = await postAs(remoteRo, {
    runId: ownerOkId,
    language: "ts",
    mode: "read",
    member: "ts:@pe/ducts#hashCanonical",
  });
  expect(crossReplay.status).toBe(409);
});

test("Stop follows the Pea turn through the Host and leaves another session running", async () => {
  const host = await bootHost({ exchange: () => jsonReply({}) });
  cleanup.push(host.close);
  const root = { thread: randomUUID(), turn: randomUUID() };
  const child = { thread: randomUUID(), turn: randomUUID() };
  await settle(host.runs.open(root, [], false));
  await settle(host.runs.open(child, [root], false));
  const pea = host.inProc.fetch({
    ...caller,
    caller: { kind: "pea", context: "chat", thread: child.thread, run: child, root },
  });
  const human = host.inProc.fetch(caller);
  const runId = randomUUID();
  const post = (send: typeof human, body: object) =>
    send(IN_PROC_BASE_URL + "/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: "ts", timeoutMs: 12000, ...body }),
    });
  const read = async () => (await human(IN_PROC_BASE_URL + "/runs/" + runId)).json();
  const first = post(pea, {
    sessionId: "one",
    runId,
    source: 'import {revit} from "@pe/revit"; await revit().servePing(); while(true){}',
  });
  await expect.poll(read).toMatchObject({ phase: "executing", invokedCalls: ["servePing"] });
  const second = await post(human, { sessionId: "two", source: "export default 42" });
  expect(await second.json()).toMatchObject({ status: "succeeded", result: 42 });
  expect(await read()).toMatchObject({ status: "running" });
  await settle(host.runs.apply({ type: "stop-requested", ...root }));
  expect(await (await first).json()).toMatchObject({ status: "cancelled" });
  expect(
    await (await post(human, { sessionId: "one", source: "export default 12" })).json(),
  ).toMatchObject({ result: 12 });
});

test("replay requires the same request while running and after settlement", async () => {
  const { run } = fixture();
  const runId = randomUUID();
  const source = "export default input=>input";
  const request = { runId, input: 5 };
  const first = run(source, request);
  expect(() => run("export default 6", request)).toThrow("Run id conflict");
  expect(await first.result).toMatchObject({ result: 5 });
  expect(() => run("export default 6", request)).toThrow("Run id conflict");
  expect(() => run(source, { runId, input: 6 })).toThrow("Run id conflict");
  expect(await run(source, request).result).toMatchObject({ result: 5 });
});
