import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { Effect } from "effect";
import { osUserProductRoot } from "@pe/host-contracts/node/service-identity";
import { runtimeRoot } from "@pe/runtime/runtime-owner";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, access, readdir, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import {
  openBrowser,
  attachBrowser,
  connectBrowser,
  connectCdp,
  connectCdpEffect,
  getBrowserEndpoint,
  getProtocol,
  getTargets,
  listBrowsers,
  type BrowserSession,
  type BrowserPage,
  type SessionInfo,
  type CdpEvent,
  type ObservationRecord,
} from "../src/index.ts";
import { revitSessionEndpoint } from "../src/revit-session.ts";
import { fixtureServer } from "./fixtures/server.ts";
import { actionTrace } from "./fixtures/action-trace.ts";
import { readSessionReceipt } from "../src/receipts.ts";
import { assertProfileAvailable, browserHome } from "../src/platform.ts";
import { guardianClient } from "../src/attached-guardian.ts";
import {
  processIdentities,
  sameProcess,
  rescueProcess,
  windowsAppRegistrations,
  type ProcessIdentity,
} from "./fixtures/process-custody.ts";

const receipts: Record<string, unknown> = {
  source: resolve(import.meta.dirname, "../../../.."),
  started: new Date().toISOString(),
  manual: {
    google:
      "UNPROVEN: human must sign in through the retained profile's native Google UI, close and reopen, then confirm signed-in UI; no credentials are read by automation.",
    consent:
      "PROVEN by parent: personal-attach-proof.json records the real human-approved default autoConnect path with source hashes, trusted input, pre-existing tab preservation, own tab removal and closed keeper. personal-chrome-after.json records PID 70468 alive. This suite never contacts personal Chrome.",
  },
};
const receiptPath =
  process.env.PE_BROWSER_ACCEPTANCE_RECEIPT ??
  resolve(import.meta.dirname, "../../../../.artifacts/runs/browser-20261024-port/acceptance.json");
const sessions = new Set<BrowserSession>();
const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
function startCli(...args: string[]) {
  return exec(process.execPath, [cliPath, "--home", home, ...args], {
    timeout: 30_000,
    windowsHide: true,
  });
}
function cliRecords(stdout: string) {
  return stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
async function cli(...args: string[]) {
  return cliRecords((await startCli(...args)).stdout);
}
const children = new Set<ChildProcess>();
const processIds = new Set<number>();
const processHistory: ProcessIdentity[] = [];
const pidReassignments: { expected: ProcessIdentity; actual: ProcessIdentity }[] = [];
let home: string;
let server: Awaited<ReturnType<typeof fixtureServer>>;
const previousEnvironment = {
  PE_BROWSER_HOME: process.env.PE_BROWSER_HOME,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  PE_TOOLS_PRODUCT_HOME: process.env.PE_TOOLS_PRODUCT_HOME,
};
async function sourceHashes() {
  const paths = [
    ...(await readdir(new URL("../src", import.meta.url), { recursive: true }))
      .filter((path) => path.endsWith(".ts"))
      .map((path) => "../src/" + path.replaceAll("\\", "/")),
    "./acceptance.test.ts",
    "./fixtures/page.html",
    "./fixtures/server.ts",
    "./fixtures/worker.ts",
    "./fixtures/action-trace.ts",
    "./fixtures/public-types.typecheck.ts",
    "./fixtures/process-custody.ts",
    "../tsconfig.build.json",
    "../tsconfig.typing.json",
    "../package.json",
    "../native/Guardian.cs",
    "../native/Pe.Browser.Guardian.exe.config",
    "../vite.config.ts",
    "../../../tests/isolated-home/global-setup.ts",
    "../../../tests/isolated-home/setup.ts",
    "../../../pnpm-lock.yaml",
    "../../../tests/e2e/cdp.ts",
  ];
  const contractsRequire = createRequire(
    new URL("../../host-contracts/package.json", import.meta.url),
  );
  const contractImplementations = new URL(
    "./product.ts",
    import.meta.resolve("@pe/host-contracts/contracts"),
  );
  const contractSources = [
    new URL(import.meta.resolve("@pe/host-contracts/node/service-identity")),
    new URL(import.meta.resolve("@pe/host-contracts/node/product-paths")),
    new URL(import.meta.resolve("@pe/host-contracts/node/service-credentials")),
    contractImplementations,
    new URL("../vendor/generated/product.g.ts", contractImplementations),
  ];
  const sources = [
    ...paths.map((path) => [path, new URL(path, import.meta.url)] as const),
    ...contractSources.map(
      (url) =>
        [relative(import.meta.dirname, fileURLToPath(url)).replaceAll("\\", "/"), url] as const,
    ),
  ];
  const sdk = ["@pe/revit-client/pe-service", "@pe/revit-client/pe-service-host"];
  return Object.fromEntries(
    await Promise.all(
      [...sources, ...sdk.map((name) => [name, contractsRequire.resolve(name)] as const)].map(
        async ([name, source]) => [
          name,
          createHash("sha256")
            .update(await readFile(source))
            .digest("hex"),
        ],
      ),
    ),
  );
}
type ProcessRow = { ProcessId: number; ParentProcessId: number };
async function browserCensus(): Promise<ProcessRow[]> {
  if (process.platform !== "win32") return [];
  const result = await exec(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"name = 'chrome.exe' OR name = 'msedge.exe'\" | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress",
    ],
    { windowsHide: true, timeout: 10_000 },
  );
  const rows = result.stdout.trim() ? JSON.parse(result.stdout) : [];
  return Array.isArray(rows) ? rows : [rows];
}
const alive = (pid?: number) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(
  read: () => Promise<T> | T,
  label: string,
  ms = 15_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await pause(50);
  }
  throw new Error(`Acceptance deadline: ${label}`);
}
async function remember(info: SessionInfo) {
  const pids = [info.pid, info.keeperPid, info.guardianPid].filter((pid): pid is number => !!pid);
  const identities = await processIdentities(pids);
  expect(
    identities.map((identity) => identity.pid).sort((a, b) => a - b),
    "ready session process identities must be captured",
  ).toEqual([...pids].sort((a, b) => a - b));
  for (const identity of identities) {
    const provenance = identity.pid === info.pid ? info.profile : resolve(info.receipt, "..");
    expect(
      identity.command.toLowerCase(),
      "live process must match this session's provenance",
    ).toContain(provenance!.toLowerCase());
    if (!processHistory.some((previous) => sameProcess(previous, identity)))
      processHistory.push(identity);
  }
  for (const pid of pids) processIds.add(pid);
  return identities;
}
async function ownedSurvivors() {
  const current = await processIdentities([...processIds].filter(alive));
  for (const actual of current) {
    for (const expected of processHistory.filter((previous) => previous.pid === actual.pid)) {
      if (
        !sameProcess(expected, actual) &&
        !pidReassignments.some((row) => sameProcess(row.actual, actual))
      )
        pidReassignments.push({ expected, actual });
    }
  }
  return current.filter((actual) =>
    processHistory.some((expected) => sameProcess(expected, actual)),
  );
}
async function launch(options: Parameters<typeof openBrowser>[0] = {}) {
  const session = await openBrowser({
    home,
    ...(options.mode === "visible" && { viewport: { width: 960, height: 640 } }),
    ...options,
  });
  sessions.add(session);
  await remember(session.info);
  return session;
}
function worker(mode: string, value = "", target = "") {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/worker.ts", import.meta.url)), mode, home, value, target],
    {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  children.add(child);
  const messages: any[] = [];
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.on("message", (message) => messages.push(message));
  return {
    child,
    async message(kind: string) {
      return until(
        () => {
          const index = messages.findIndex((message) => message.kind === kind);
          if (index >= 0) return messages.splice(index, 1)[0];
          if (child.exitCode !== null || child.signalCode !== null)
            throw new Error(`Worker exited before ${kind}: ${stderr}`);
        },
        `worker ${child.pid} ${kind}`,
        30_000,
      );
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.send("close");
      await until(() => child.exitCode !== null || child.signalCode !== null, "worker close");
    },
  };
}
async function evaluate<T>(page: BrowserPage, expression: string): Promise<T> {
  const result = await page.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value as T;
}
async function point(page: BrowserPage, selector: string) {
  const result = await evaluate<{ x: number; y: number }>(
    page,
    `(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing control');const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,selector:${JSON.stringify(selector)},hit:document.elementFromPoint(x,y)?.outerHTML.slice(0,240),viewport:{width:innerWidth,height:innerHeight},scroll:{x:scrollX,y:scrollY},visibility:document.visibilityState}})()`,
  );
  return { x: result.x, y: result.y };
}
async function click(page: BrowserPage, selector: string) {
  const position = await point(page, selector);
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...position });
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    ...position,
    button: "left",
    clickCount: 1,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    ...position,
    button: "left",
    clickCount: 1,
  });
}

function futureEvent(page: BrowserPage, method: string, timeoutMs = 15_000) {
  let accept!: (event: CdpEvent) => void;
  let reject!: (error: Error) => void;
  const event = new Promise<CdpEvent>((resolve, fail) => {
    accept = resolve;
    reject = fail;
  });
  const unsubscribe = page.subscribe((value) => {
    if (value.method !== method) return;
    clearTimeout(timer);
    unsubscribe();
    accept(value);
  });
  const timer = setTimeout(() => {
    unsubscribe();
    reject(new Error(`Future event deadline: ${method}`));
  }, timeoutMs);
  return {
    event,
    cancel: () => {
      clearTimeout(timer);
      unsubscribe();
    },
  };
}

beforeAll(async () => {
  const testHomeRoot = process.env.PE_TEST_HOME_ROOT;
  if (!testHomeRoot) throw new Error("Browser acceptance requires isolated-home global setup.");
  home = await mkdtemp(join(testHomeRoot, "pe-browser-acceptance-"));
  process.env.PE_BROWSER_HOME = home;
  process.env.LOCALAPPDATA = join(home, "os-user");
  process.env.PE_TOOLS_PRODUCT_HOME = join(home, "product-home");
  await mkdir(osUserProductRoot(), { recursive: true });
  receipts.storageEnvironment = {
    testHomeRoot,
    localAppData: process.env.LOCALAPPDATA,
    productHome: process.env.PE_TOOLS_PRODUCT_HOME,
  };
  receipts.browserCensusBefore = await browserCensus();
  receipts.sourceHashes = await sourceHashes();
  receipts.checkoutHead = (
    await exec("git", ["rev-parse", "HEAD"], { cwd: resolve(import.meta.dirname, "../../../..") })
  ).stdout.trim();
  server = await fixtureServer();
  receipts.home = home;
  receipts.fixture = server.url;
});
afterAll(async () => {
  try {
    const cleanup: string[] = [];
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const session of sessions) {
      if (!alive(session.info.keeperPid)) continue;
      const receipt = await readSessionReceipt(session.info.receipt);
      if (receipt?.status !== "closed")
        await session.close().catch((error) => cleanup.push(String(error)));
    }
    // Recover published worker receipts even if the public list operation itself is broken.
    for (const id of await readdir(home)) {
      if (!/^[a-f0-9-]{36}$/i.test(id)) continue;
      try {
        const receipt = await readSessionReceipt(join(home, id, "session.json"));
        if (!receipt) continue;
        if (receipt.status !== "active") continue;
        await remember(receipt.info);
        const session = await connectBrowser(id, { home });
        await session.close();
      } catch (error) {
        cleanup.push(String(error));
      }
    }
    await until(
      async () => (await ownedSurvivors()).length === 0,
      "final owned process census",
      5000,
    ).catch(() => undefined);
    // Windows can reuse an exited keeper PID while later cases are still running.
    const survivorIdentities = await ownedSurvivors();
    const survivors = survivorIdentities.map((identity) => identity.pid);
    receipts.unexpectedSurvivorsBeforeRescue = survivors;
    receipts.processHistory = processHistory;
    receipts.pidReassignments = pidReassignments;
    receipts.survivorIdentities = survivorIdentities;
    for (const identity of survivorIdentities) {
      try {
        await rescueProcess(identity);
      } catch {}
    }
    await server?.close();
    receipts.browserCensusAfter = await browserCensus();
    receipts.sourceHashesAfter = await sourceHashes();
    receipts.cleanupErrors = cleanup;
    receipts.finished = new Date().toISOString();
    const output = receiptPath;
    await mkdir(resolve(output, ".."), { recursive: true });
    await writeFile(output, JSON.stringify(receipts, null, 2));
    if (!survivors.length && !cleanup.length) await rm(home, { recursive: true, force: true });
    expect(survivors, "owned process census must be empty before rescue").toEqual([]);
    expect(cleanup, "session cleanup must not require rescue").toEqual([]);
    expect(receipts.sourceHashesAfter, "source must stay stable during browser acceptance").toEqual(
      receipts.sourceHashes,
    );
  } finally {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    receipts.environmentRestored = Object.entries(previousEnvironment).every(
      ([key, value]) => process.env[key] === value,
    );
    await mkdir(resolve(receiptPath, ".."), { recursive: true });
    await writeFile(receiptPath, JSON.stringify(receipts, null, 2));
  }
});

test("A0 default browser home uses the canonical isolated product root", async () => {
  const expectedProductRoot = runtimeRoot();
  const namespace = osUserProductRoot();
  const browser = await openBrowser();
  sessions.add(browser);
  await remember(browser.info);
  expect(browser.info.receipt).toBe(
    join(expectedProductRoot, "state", "browser", browser.info.id, "session.json"),
  );
  expect(await exists(browser.info.receipt)).toBe(true);
  expect((await listBrowsers()).map((info) => info.id)).toEqual([browser.info.id]);
  const page = await browser.page();
  expect(await evaluate(page, "1+1")).toBe(2);
  await browser.close();
  expect(await listBrowsers()).toEqual([]);
  expect((await readSessionReceipt(browser.info.receipt))?.status).toBe("closed");
  receipts.A0 = {
    productRoot: expectedProductRoot,
    osUserProductRoot: namespace,
    info: browser.info,
    targetId: page.targetId,
  };
});

test("A1 typed/raw forwarding, concurrent replies, isolated events and live schema", async () => {
  expect(await cli("list")).toEqual([[]]);
  const browser = await launch();
  const page = await browser.page({ url: server.url });
  await page.send("Runtime.enable");
  const events: string[] = [];
  const throwing = page.subscribe(() => {
    throw new Error("deliberate subscriber fault");
  });
  const unsubscribe = page.subscribe((event) => events.push(event.method));
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, value) => evaluate<number>(page, String(value))),
  );
  expect(results).toEqual(Array.from({ length: 20 }, (_, value) => value));
  await page.sendRaw("Runtime.evaluate", { expression: "console.log('event-witness')" });
  await until(
    () => events.includes("Runtime.consoleAPICalled"),
    "event delivered despite subscriber throw",
  );
  throwing();
  unsubscribe();
  const before = events.length;
  await page.sendRaw("Runtime.evaluate", { expression: "console.log('after-unsubscribe')" });
  await pause(100);
  expect(events.length).toBe(before);
  await expect(page.sendRaw("PeAcceptance.newerUnknownCommand")).rejects.toMatchObject({
    code: "ProtocolError",
    method: "PeAcceptance.newerUnknownCommand",
    outcome: "rejected",
  });
  const protocol = await browser.protocol();
  expect(
    (protocol.domains as { domain: string }[]).some((domain) => domain.domain === "Page"),
  ).toBe(true);
  const direct = await connectCdp(await getBrowserEndpoint(browser.info.endpoint));
  expect((await direct.send("Browser.getVersion")).product).toContain("Chrome");
  await direct.close();
  let scoped!: Awaited<ReturnType<typeof connectCdp>>;
  const endpoint = await getBrowserEndpoint(browser.info.endpoint);
  // effect-edge: island, phase 5
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        scoped = yield* connectCdpEffect(endpoint);
        yield* Effect.promise(() => scoped.send("Browser.getVersion"));
      }),
    ),
  );
  await expect(scoped.send("Browser.getVersion")).rejects.toMatchObject({ code: "Closed" });
  receipts.A1 = {
    info: browser.info,
    targetId: page.targetId,
    concurrentReplies: results,
    protocolDomains: (protocol.domains as unknown[]).length,
  };
  await page.close();
  const help = await cli("help", browser.info.id, "Page.navigate");
  expect(help[0].help).toContain("Page.navigate");
  expect(help[0].help).toContain("url: string");
  const cliPage = await browser.page();
  const cliTarget = cliPage.targetId;
  await cliPage.release();
  const paramsFile = join(home, "cli-params.json");
  await writeFile(paramsFile, JSON.stringify({ expression: "6*7", returnByValue: true }));
  const forwarded = await cli(
    browser.info.id,
    "Runtime.evaluate",
    "--target",
    cliTarget,
    "--params-file",
    paramsFile,
  );
  expect(forwarded[0].result.value).toBe(42);
  const observeCli = startCli(
    "events",
    browser.info.id,
    "--target",
    cliTarget,
    "--method",
    "Runtime.consoleAPICalled",
    "--method",
    "Network",
    "--duration-ms",
    "2200",
  );
  const lines = createInterface({ input: observeCli.child.stdout! });
  const firstLine = new Promise<string>((resolve) => lines.once("line", resolve));
  try {
    const first = await Promise.race([firstLine, observeCli.then((result) => result.stdout)]);
    expect(JSON.parse(first)).toEqual({ kind: "ready", targetId: cliTarget });
    const actor = await browser.page({ targetId: cliTarget });
    await actor.send("Runtime.evaluate", { expression: "console.log('cli-event-witness')" });
    await actor.release();
  } finally {
    lines.close();
  }
  const stream = cliRecords((await observeCli).stdout);
  expect(stream).toContainEqual(
    expect.objectContaining({
      kind: "event",
      method: "Runtime.consoleAPICalled",
      params: expect.objectContaining({
        args: expect.arrayContaining([expect.objectContaining({ value: "cli-event-witness" })]),
      }),
    }),
  );
  expect(stream.at(-1)).toEqual({ kind: "end", targetId: cliTarget, reason: "timeout" });
  receipts.cli = { help, forwarded, stream };
  await browser.close();
});

test("CLI observes a target while a different client holds its actor lease", async () => {
  const browser = await launch({ mode: "headless" });
  try {
    const actor = await browser.page();
    const stream = await cli(
      "events",
      browser.info.id,
      "--target",
      actor.targetId,
      "--method",
      "Runtime",
      "--duration-ms",
      "100",
    );
    expect(stream[0]).toMatchObject({ kind: "ready", targetId: actor.targetId });
    expect(stream.at(-1)).toEqual({ kind: "end", targetId: actor.targetId, reason: "timeout" });
  } finally {
    await browser.close();
  }
});

test("independent observation filters, failed setup, reconnect and terminal records", async () => {
  const browser = await launch({ mode: "headless" });
  const watchClient = await connectBrowser(browser.info.id, { home });
  try {
    const actor = await browser.page({ url: server.url });
    const { targetId } = actor;
    const firstRecords: ObservationRecord[] = [];
    const secondRecords: ObservationRecord[] = [];
    const failedRecords: ObservationRecord[] = [];
    const first = await browser.observe(
      { targetId, methods: ["Network", "Runtime.consoleAPICalled"] },
      (record) => firstRecords.push(record),
    );
    const second = await watchClient.observe({ targetId, methods: ["Runtime"] }, (record) =>
      secondRecords.push(record),
    );
    expect(firstRecords[0]).toEqual({ kind: "ready", targetId });
    expect(secondRecords[0]).toEqual({ kind: "ready", targetId });
    await expect(watchClient.page({ targetId })).rejects.toMatchObject({ code: "PageBusy" });
    // Exercise the keeper's command check directly with the observer's control socket.
    await expect(
      Reflect.get(watchClient, "call").call(watchClient, "page.send", {
        targetId,
        method: "Runtime.evaluate",
        params: { expression: "1" },
      }),
    ).rejects.toMatchObject({ code: "PageBusy", outcome: "not-sent" });
    await expect(
      watchClient.observe({ targetId, methods: ["Runtime", "UnknownDomain"] }, (record) =>
        failedRecords.push(record),
      ),
    ).rejects.toMatchObject({ code: "ProtocolError", method: "UnknownDomain.enable" });
    await expect(
      watchClient.observe({ targetId: "bad-target" }, (record) => failedRecords.push(record)),
    ).rejects.toMatchObject({ code: "ProtocolError" });
    expect(failedRecords).toEqual([]);
    await expect(
      startCli("events", browser.info.id, "--target", targetId, "--method", "UnknownDomain"),
    ).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining('"method":"UnknownDomain.enable"'),
    });
    await actor.send("Runtime.evaluate", {
      expression: "console.log('observation-witness'); fetch(location.href).then(() => 1)",
      awaitPromise: true,
    });
    const saw = (records: ObservationRecord[], method: string) =>
      records.some((record) => record.kind === "event" && record.method === method);
    await until(
      () =>
        saw(firstRecords, "Network.requestWillBeSent") &&
        saw(firstRecords, "Runtime.consoleAPICalled") &&
        saw(secondRecords, "Runtime.consoleAPICalled"),
      "both observer filters received their matching events",
    );
    expect(
      secondRecords
        .filter((record) => record.kind === "event")
        .every((record) => record.method.startsWith("Runtime.")),
    ).toBe(true);
    await watchClient.disconnect();
    expect(await second.ended).toEqual({ kind: "end", targetId, reason: "stopped" });
    const reconnected = await connectBrowser(browser.info.id, { home });
    try {
      const replacement = await reconnected.observe({ targetId }, () => {});
      await replacement.close();
      expect(await replacement.ended).toEqual({ kind: "end", targetId, reason: "stopped" });
      expect(await evaluate(actor, "6 * 7")).toBe(42);
      await actor.close();
      expect(await first.ended).toEqual({ kind: "end", targetId, reason: "target-closed" });
    } finally {
      await reconnected.disconnect();
    }
    const nextActor = await browser.page();
    const remote = await connectBrowser(browser.info.id, { home });
    const remaining = await remote.observe({ targetId: nextActor.targetId }, () => {});
    await browser.close();
    expect(await remaining.ended).toEqual({
      kind: "end",
      targetId: nextActor.targetId,
      reason: "connection-lost",
      outcome: "unknown",
    });
  } finally {
    await watchClient.disconnect();
    await browser.close();
  }
});

test("verified Revit-session endpoint uses the existing attach flow against local CDP", async () => {
  const foreign = await launch({ mode: "headless" });
  try {
    const port = Number(new URL(foreign.info.endpoint).port);
    const endpoint = await revitSessionEndpoint(
      "fixture",
      async () => [
        { id: "fixture", case: "controlled-active", devtoolsPort: port, process: { pid: 42 } },
      ],
      async () => ({
        listeners: [85],
        processes: [
          { ProcessId: 85, ParentProcessId: 42, Name: "msedgewebview2.exe" },
          { ProcessId: 42, ParentProcessId: 1, Name: "Revit.exe" },
        ],
      }),
    );
    const attached = await attachBrowser({ endpoint, home });
    sessions.add(attached);
    try {
      expect(attached.info.custody).toBe("attached");
      expect(attached.info.endpoint).toBe(foreign.info.endpoint);
      const page = await attached.page({ url: server.url });
      expect(await evaluate(page, "location.origin")).toBe(new URL(server.url).origin);
      const observation = await attached.observe(
        { targetId: page.targetId, methods: ["Runtime"] },
        () => {},
      );
      await page.close();
      expect((await observation.ended).reason).toBe("target-closed");
    } finally {
      await attached.close();
    }
    expect(await foreign.targets()).not.toHaveLength(0);
  } finally {
    await foreign.close();
  }
});

test("A2 real headless and visible owned launch with target provenance", async () => {
  const results = [];
  for (const mode of ["headless", "visible"] as const) {
    const browser = await launch({
      mode,
      args: ["--window-position=40,40", "--window-size=800,600"],
    });
    const page = await browser.page({ url: server.url });
    await until(
      () =>
        evaluate<string>(page, "document.title").then(
          (value) => value === "Pe browser native acceptance",
        ),
      "native page title",
    );
    expect(browser.info.custody).toBe("owned");
    expect(browser.info.mode).toBe(mode);
    expect(alive(browser.info.pid)).toBe(true);
    if (mode === "visible") await page.send("Page.bringToFront");
    results.push({ info: browser.info, targetId: page.targetId });
    await browser.close();
    await until(() => !alive(browser.info.pid), "owned browser process closed");
  }
  receipts.A2 = results;
});

test("private control uses inherited pipes for a visible owned browser", async () => {
  const browser = await launch({ mode: "visible", privateControl: true });
  try {
    const { id, pid, keeperPid, endpoint, profile } = browser.info;
    expect(endpoint).toBe("");
    await expect(connectBrowser(id, { home })).rejects.toMatchObject({ code: "PrivateControl" });
    await expect(access(join(profile!, "DevToolsActivePort"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const page = await browser.page({ url: server.url });
    await until(
      async () => (await page.evaluate(() => document.title)) === "Pe browser native acceptance",
      "fixture loads over pipe control",
    );
    await page.release();
    const held = await browser.targets();
    expect(held.map((target) => target.id)).toContain(page.targetId);
    const resumed = await browser.page({ targetId: page.targetId });
    expect(await resumed.evaluate(() => document.title)).toBe("Pe browser native acceptance");
    if (process.platform === "win32") {
      const { stdout } = await exec(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `
        $ownedIds = @(${pid},${keeperPid})
        $processes = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -in $ownedIds } | Select-Object ProcessId, CommandLine
        $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -in $ownedIds } | Select-Object OwningProcess, LocalAddress, LocalPort)
        @{ processes = @($processes); listeners = $listeners } | ConvertTo-Json -Compress
      `,
        ],
        { windowsHide: true },
      );
      const evidence = JSON.parse(stdout);
      expect(evidence.processes).toHaveLength(2);
      expect(
        evidence.processes.find((item: { ProcessId: number }) => item.ProcessId === pid)
          .CommandLine,
      ).toContain("--remote-debugging-pipe");
      expect(
        evidence.processes.find((item: { ProcessId: number }) => item.ProcessId === pid)
          .CommandLine,
      ).not.toContain("--remote-debugging-port");
      expect(evidence.listeners).toEqual([]);
      receipts.privateControl = evidence;
    }
  } finally {
    await browser.close();
  }
  await until(() => !alive(browser.info.pid), "private browser process closed");
}, 60_000);

test("A3 four independent workers and two attached clients with target contention", async () => {
  const workers = Array.from({ length: 4 }, () => worker("owned"));
  const ready = await Promise.all(workers.map((item) => item.message("ready")));
  for (const item of ready) await remember(item.info);
  expect(new Set(ready.map((item) => item.info.pid)).size).toBe(4);
  expect(new Set(ready.map((item) => item.info.profile)).size).toBe(4);
  for (const item of workers) item.child.send("read");
  const reads = await Promise.all(workers.map((item) => item.message("read")));
  reads.forEach((row, index) => expect(row.value).toBe(`worker-${workers[index]!.child.pid}`));
  await Promise.all(workers.map((item) => item.stop()));
  for (const item of ready)
    await until(() => !alive(item.info.pid), "parallel worker browser closed");
  const foreign = await launch();
  const attachedSession = await attachBrowser({ endpoint: foreign.info.endpoint, home });
  sessions.add(attachedSession);
  await remember(attachedSession.info);
  const competingHome = join(home, "other-client-home");
  await expect(
    attachBrowser({ endpoint: foreign.info.endpoint, home: competingHome }),
  ).rejects.toMatchObject({
    code: "AttachmentBusy",
    data: { existing: { id: attachedSession.info.id, home: browserHome(home).path } },
  });
  const cliBusy = await exec(
    process.execPath,
    [cliPath, "--home", competingHome, "attach", "--endpoint", foreign.info.endpoint],
    {
      timeout: 30_000,
      windowsHide: true,
    },
  ).then(
    () => {
      throw new Error("Duplicate CLI attachment unexpectedly succeeded");
    },
    (error) => {
      expect(error.code).toBe(1);
      return JSON.parse(String(error.stderr).trim());
    },
  );
  expect(cliBusy.error).toMatchObject({
    code: "AttachmentBusy",
    data: { existing: { id: attachedSession.info.id, home: browserHome(home).path } },
  });
  const secondProductHome = join(home, "second-product-home");
  const crossProductBusy = await exec(
    process.execPath,
    [cliPath, "--home", competingHome, "attach", "--endpoint", foreign.info.endpoint],
    {
      timeout: 30_000,
      windowsHide: true,
      env: { ...process.env, PE_TOOLS_PRODUCT_HOME: secondProductHome },
    },
  ).then(
    async (result) => {
      const unexpected = JSON.parse(result.stdout);
      const session = await connectBrowser(unexpected.id, { home: competingHome });
      sessions.add(session);
      await remember(session.info);
      await session.close();
      throw new Error("Cross-product-home attachment unexpectedly succeeded");
    },
    (error) => {
      expect(error.code).toBe(1);
      return JSON.parse(String(error.stderr).trim());
    },
  );
  expect(crossProductBusy.error).toMatchObject({
    code: "AttachmentBusy",
    data: { existing: { id: attachedSession.info.id, home: browserHome(home).path } },
  });
  const clients = [
    worker("connect", attachedSession.info.id),
    worker("connect", attachedSession.info.id),
  ];
  const attached = await Promise.all(clients.map((item) => item.message("ready")));
  expect(attached[0].targetId).not.toBe(attached[1].targetId);
  const contender = await connectBrowser(attached[0].info.id, { home, clientId: "contender" });
  await expect(contender.page({ targetId: attached[0].targetId })).rejects.toMatchObject({
    code: "PageBusy",
  });
  await contender.disconnect();
  clients.forEach((item) => item.child.send("read"));
  const attachedReads = await Promise.all(clients.map((item) => item.message("read")));
  attachedReads.forEach((row, index) =>
    expect(row.value).toBe(`worker-${clients[index]!.child.pid}`),
  );
  clients[0]!.child.kill("SIGKILL");
  await until(
    async () =>
      !(await attachedSession.targets()).some((target) => target.id === attached[0].targetId),
    "killed shared client created target cleanup",
  );
  clients[1]!.child.send("navigate");
  await clients[1]!.message("navigated");
  clients[1]!.child.send("read");
  const survivor = await clients[1]!.message("read");
  expect(survivor.value).toBe("surviving-client");
  await clients[1]!.stop();
  await attachedSession.close();
  expect(alive(foreign.info.pid)).toBe(true);
  receipts.A3 = {
    workers: ready,
    reads,
    attached,
    attachedReads,
    survivor,
    cliBusy,
    crossProductBusy,
    productHomes: [process.env.PE_TOOLS_PRODUCT_HOME, secondProductHome],
    osUserProductRoot: osUserProductRoot(),
  };
  await foreign.close();
});

test("A4 abort, deadline, disconnect, assertion/launch failure and hard-kill cleanup", async () => {
  const browser = await launch();
  const page = await browser.page();
  await expect(
    page.sendRaw(
      "Runtime.evaluate",
      {
        expression:
          "globalThis.timeoutMutations=(globalThis.timeoutMutations??0)+1;new Promise(()=>{})",
        awaitPromise: true,
      },
      { timeoutMs: 100 },
    ),
  ).rejects.toMatchObject({ code: "Timeout", outcome: "unknown" });
  await pause(200);
  expect(await evaluate(page, "globalThis.timeoutMutations")).toBe(1);
  const abort = new AbortController();
  const aborted = page.sendRaw(
    "Runtime.evaluate",
    { expression: "new Promise(()=>{})", awaitPromise: true },
    { signal: abort.signal },
  );
  const abortCheck = expect(aborted).rejects.toMatchObject({ code: "Aborted", outcome: "unknown" });
  abort.abort();
  await abortCheck;
  const direct = await connectCdp(
    (await browser.targets()).find((target) => target.id === page.targetId)!.webSocketDebuggerUrl!,
  );
  const pending = direct.sendRaw("Runtime.evaluate", {
    expression: "new Promise(()=>{})",
    awaitPromise: true,
  });
  const dropped = expect(pending).rejects.toMatchObject({ outcome: "unknown" });
  await direct.close();
  await dropped;
  await browser.close();
  const badHome = join(home, "failed-launch");
  await expect(
    openBrowser({
      home: badHome,
      executablePath: join(home, "missing-browser.exe"),
      timeoutMs: 500,
    }),
  ).rejects.toBeDefined();
  expect(await listBrowsers({ home: badHome })).toEqual([]);
  let failed!: SessionInfo;
  try {
    const owned = await launch();
    failed = owned.info;
    try {
      expect(false, "forced assertion failure").toBe(true);
    } finally {
      await owned.close();
    }
  } catch (error) {
    expect(String(error)).toContain("forced assertion failure");
  }
  expect(alive(failed.pid)).toBe(false);
  const kills = [];
  for (const killed of ["worker", "keeper"] as const) {
    const item = worker("owned");
    const ready = await item.message("ready");
    await remember(ready.info);
    if (killed === "worker") item.child.kill("SIGKILL");
    else {
      expect(ready.info.keeperPid).toBeTypeOf("number");
      process.kill(ready.info.keeperPid, "SIGKILL");
    }
    await until(() => !alive(ready.info.pid), `${killed} hard kill reaps owned Chrome`, 20_000);
    await until(
      async () => !(await exists(ready.info.profile)),
      `${killed} hard kill deletes disposable profile`,
      20_000,
    );
    if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill("SIGKILL");
    kills.push({ killed, ...ready });
  }
  receipts.A4 = { failedLaunch: badHome, assertionFailure: failed, kills };
});

test("A5 retained authenticated HttpOnly cookie survives reopen; concurrent profile lock refuses", async () => {
  const profile = join(home, "retained profile Ω 雪");
  const browser = await launch({ profile });
  await writeFile(join(home, "ordinary-fixture.json"), "{}");
  await mkdir(join(home, "ordinary-profile-directory"));
  expect((await listBrowsers({ home })).map((info) => info.id)).toEqual([browser.info.id]);
  const page = await browser.page({ url: server.url });
  await until(
    () => evaluate<string>(page, "location.origin").then((origin) => origin === server.url),
    "retained origin",
  );
  await page.send("Runtime.evaluate", {
    expression: "localStorage.setItem('retained','native-profile-state')",
  });
  const authStart = server.authRequests.length;
  await click(page, "#sign-in");
  await until(
    () =>
      evaluate<string>(page, "document.body.innerText").then((text) =>
        text.includes("Signed in as fixture-operator"),
      ),
    "native sign-in rendered account",
  );
  expect(
    server.authRequests
      .slice(authStart)
      .some((request) => request.path === "/sign-in" && request.method === "POST"),
  ).toBe(true);
  expect(
    server.authRequests
      .slice(authStart)
      .some((request) => request.path === "/account" && request.authenticated),
  ).toBe(true);
  // The account cookie is HttpOnly: rendered authenticated UI and the server witness own this proof.
  expect(await evaluate<string>(page, "document.cookie")).not.toContain("pe_fixture_auth");
  await browser.close();
  expect(await exists(profile)).toBe(true);
  const reopened = await launch({ profile });
  const reread = await reopened.page({ url: server.url + "/account" });
  await until(
    () => evaluate<string>(reread, "location.origin").then((origin) => origin === server.url),
    "reopened origin",
  );
  expect(await evaluate(reread, "localStorage.getItem('retained')")).toBe("native-profile-state");
  await until(
    () =>
      evaluate<string>(reread, "document.body.innerText").then((text) =>
        text.includes("Signed in as fixture-operator"),
      ),
    "retained authenticated account after restart",
  );
  expect(
    server.authRequests
      .slice(authStart)
      .filter((request) => request.path === "/account" && request.authenticated).length,
  ).toBeGreaterThanOrEqual(2);
  receipts.A5 = {
    profile,
    first: browser.info,
    reopened: reopened.info,
    serverObservedAuth: server.authRequests.slice(authStart),
    googleSignIn: "manual checkpoint, not exercised",
  };
  await expect(assertProfileAvailable(profile, join(home, "a5-guardian"))).rejects.toMatchObject({
    code: "ProfileBusy",
  });
  await expect(openBrowser({ home, profile, timeoutMs: 1000 })).rejects.toMatchObject({
    code: "ProfileBusy",
  });
  await reopened.close();
  expect(await exists(profile)).toBe(true);
});

test("A6 attached close/client death preserve foreign browser and borrowed page", async () => {
  const foreign = await launch();
  const borrowed = await foreign.page({ url: server.url });
  const borrowedId = borrowed.targetId;
  await borrowed.release();
  const attached = await attachBrowser({ endpoint: foreign.info.endpoint, home });
  sessions.add(attached);
  const claim = await attached.page({ targetId: borrowedId });
  const created = await attached.page();
  await claim.release();
  await created.release();
  await attached.close();
  expect(alive(foreign.info.pid)).toBe(true);
  const targets = await foreign.targets();
  expect(targets.some((target) => target.id === borrowedId)).toBe(true);
  expect(targets.some((target) => target.id === created.targetId)).toBe(false);
  const dead = worker("attach", foreign.info.endpoint);
  const ready = await dead.message("ready");
  const deadSession = await connectBrowser(ready.info.id, { home });
  sessions.add(deadSession);
  await remember(ready.info);
  dead.child.kill("SIGKILL");
  await until(
    async () => !(await foreign.targets()).some((target) => target.id === ready.targetId),
    "failed attached client created tab cleanup",
    20_000,
  );
  expect(alive(foreign.info.pid)).toBe(true);
  expect((await foreign.targets()).some((target) => target.id === borrowedId)).toBe(true);
  receipts.A6 = {
    foreign: foreign.info,
    borrowedId,
    createdId: created.targetId,
    failedClient: ready,
    consent:
      "parent personal-attach-proof.json passed real consent; this test uses only an owned fixture browser",
  };
  await deadSession.close();
  await foreign.close();
});

test("A7 native full-page journey: trusted input, frames, dialogs, files, network and screenshots", async () => {
  const browser = await launch();
  const trace = await actionTrace(receiptPath.replace(/\.json$/, "") + "-a7-trace.jsonl");
  const page = trace.page(await browser.page());
  receipts.A7Trace = trace.path;
  try {
    await trace.phase("setup", { info: browser.info, targetId: page.targetId });
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Network.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1400,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const events: { method: string; params: Record<string, unknown> }[] = [];
    const unsubscribe = page.subscribe((event) => events.push(event));
    await trace.phase("navigate");
    await page.send("Page.navigate", { url: server.url });
    await until(
      () => evaluate<boolean>(page, "document.readyState==='complete'"),
      "native fixture load",
    );
    await trace.phase("text-and-keyboard");
    await click(page, "#name");
    await page.send("Input.insertText", { text: "Native Ada" });
    await page.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "End",
      windowsVirtualKeyCode: 35,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "End",
      windowsVirtualKeyCode: 35,
    });
    await trace.phase("checkbox-and-native-select");
    await click(page, "#check");
    await click(page, "#choice");
    await page.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "ArrowDown",
      windowsVirtualKeyCode: 40,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "ArrowDown",
      windowsVirtualKeyCode: 40,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await trace.phase("submit-and-trust-readback");
    await click(page, "#submit");
    expect(await evaluate(page, "document.querySelector('#result').textContent")).toBe(
      "Native Ada|true|Second|trusted=true",
    );
    expect(await evaluate(page, "document.querySelector('#input-trust').textContent")).toBe(
      "input-trusted=true",
    );
    expect(await evaluate(page, "document.querySelector('#keyboard-trust').textContent")).toBe(
      "keyboard-trusted=true",
    );
    await trace.phase("hover");
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...(await point(page, "#hover")),
    });
    expect(
      await evaluate(page, "getComputedStyle(document.querySelector('#tip')).visibility"),
    ).toBe("visible");
    await trace.phase("native-range-drag");
    const start = await point(page, "#drag"),
      end = { ...start, x: start.x + 115 };
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
    await page.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...start,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    for (let step = 1; step <= 10; step++)
      await page.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: start.x + ((end.x - start.x) * step) / 10,
        y: start.y + ((end.y - start.y) * step) / 10,
        button: "left",
        buttons: 1,
      });
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...end,
      button: "left",
      clickCount: 1,
    });
    receipts.dragWitness = {
      start,
      end,
      native: await evaluate(
        page,
        "({...document.documentElement.dataset,hit:document.elementFromPoint(" +
          start.x +
          "," +
          start.y +
          ")?.outerHTML,scrollY,innerHeight})",
      ),
    };
    expect(
      await evaluate<number>(page, "Number(document.querySelector('#drag').value)"),
    ).toBeGreaterThanOrEqual(90);
    expect(await evaluate(page, "document.querySelector('#drop').textContent")).toMatch(
      /^Dragged\|trusted=true\|value=/,
    );
    await trace.phase("native-dialog");
    const dialogOpened = futureEvent(page, "Page.javascriptDialogOpening");
    const dialogResult = click(page, "#dialog").then(
      () => ({ error: undefined }),
      (error) => ({ error }),
    );
    try {
      await dialogOpened.event;
      await page.send("Page.handleJavaScriptDialog", { accept: true });
      const result = await dialogResult;
      if (result.error) throw result.error;
    } finally {
      dialogOpened.cancel();
    }
    expect(await evaluate(page, "document.querySelector('#dialog-result').textContent")).toBe(
      "accepted",
    );
    await trace.phase("popup");
    await click(page, "#popup");
    const popup = await until(
      async () => (await browser.targets()).find((target) => target.url.endsWith("/popup")),
      "native popup target",
    );
    const popupPage = trace.page(await browser.page({ targetId: popup.id }));
    expect(await evaluate(popupPage, "document.body.innerText")).toContain("Native popup");
    await popupPage.release();
    await trace.phase("file-upload");
    const document = await page.send("DOM.getDocument");
    const input = await page.send("DOM.querySelector", {
      nodeId: document.root.nodeId,
      selector: "#upload",
    });
    const upload = join(home, "native-upload.txt");
    await writeFile(upload, "native upload\n");
    await page.send("DOM.setFileInputFiles", { nodeId: input.nodeId, files: [upload] });
    expect(await evaluate(page, "document.querySelector('#file-result').textContent")).toBe(
      "native-upload.txt",
    );
    await trace.phase("network-success");
    await click(page, "#network");
    await until(
      () =>
        evaluate<string>(page, "document.querySelector('#network').textContent").then(
          (value) => value === "Resource loaded",
        ),
      "rendered network response",
    );
    expect(server.requests).toContain("/resource");
    expect(
      events.some(
        (event) =>
          event.method === "Network.responseReceived" &&
          (event.params.response as { url?: string })?.url?.endsWith("/resource"),
      ),
    ).toBe(true);
    expect(events.some((event) => event.method === "Runtime.consoleAPICalled")).toBe(true);
    await trace.phase("network-failure");
    await click(page, "#network-failure");
    await until(
      () =>
        evaluate<string>(
          page,
          "document.querySelector('#network-failure-result').textContent",
        ).then((text) => text === "Network failed"),
      "native failed network renders failure",
    );
    expect(events.some((event) => event.method === "Network.loadingFailed")).toBe(true);
    await trace.phase("console-and-page-exception");
    await click(page, "#console-failure");
    await click(page, "#page-failure");
    await until(
      () => events.some((event) => event.method === "Runtime.exceptionThrown"),
      "uncaught native page exception observed",
    );
    expect(
      events.some(
        (event) => event.method === "Runtime.consoleAPICalled" && event.params.type === "error",
      ),
    ).toBe(true);
    await trace.phase("iframe-trusted-input");
    const frames = await page.send("Page.getFrameTree");
    const frame = frames.frameTree.childFrames![0]!.frame.id;
    const world = await page.send("Page.createIsolatedWorld", { frameId: frame });
    const frameSelector = JSON.stringify('iframe[title="Native frame"]');
    const scroll = await evaluate<{ left: number; top: number }>(
      page,
      "({ left: scrollX, top: scrollY })",
    );
    try {
      await evaluate(
        page,
        `document.querySelector(${frameSelector}).scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })`,
      );
      const button = await page.send("Runtime.evaluate", {
        expression: `(() => {
          const button = document.querySelector('#frame-button');
          const { x, y, width, height } = button.getBoundingClientRect();
          const center = { x: x + width / 2, y: y + height / 2 };
          return { ...center, hit: document.elementFromPoint(center.x, center.y) === button };
        })()`,
        contextId: world.executionContextId,
        returnByValue: true,
      });
      expect(button.result.value.hit).toBe(true);
      const press = await evaluate<{ x: number; y: number; hit: boolean }>(
        page,
        `(() => {
          const frame = document.querySelector(${frameSelector});
          const rect = frame.getBoundingClientRect();
          const center = ${JSON.stringify(button.result.value)};
          const x = rect.left + frame.clientLeft + center.x;
          const y = rect.top + frame.clientTop + center.y;
          return { x, y, hit: document.elementFromPoint(x, y) === frame };
        })()`,
      );
      expect(press.hit, "the main viewport press point must hit the iframe").toBe(true);
      const pointer = { x: press.x, y: press.y, button: "left", clickCount: 1 } as const;
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...pointer });
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...pointer });
      const frameRead = await page.send("Runtime.evaluate", {
        expression: "document.querySelector('#frame-button').textContent",
        contextId: world.executionContextId,
        returnByValue: true,
      });
      expect(frameRead.result.value).toBe("Frame trusted");
    } finally {
      await evaluate(page, `scrollTo(${JSON.stringify({ ...scroll, behavior: "instant" })})`);
    }
    await trace.phase("file-download");
    const downloads = join(home, "downloads");
    await mkdir(downloads);
    const browserCdp = trace.client(
      await connectCdp(await getBrowserEndpoint(browser.info.endpoint)),
    );
    await browserCdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloads,
    });
    await click(page, "#download");
    await until(
      async () => (await readdir(downloads)).includes("fixture.txt"),
      "native downloaded file",
    );
    expect(await readFile(join(downloads, "fixture.txt"), "utf8")).toBe("Pe native download\n");
    const downloadEvidence = resolve(receiptPath, "../native-download.txt");
    await mkdir(resolve(downloadEvidence, ".."), { recursive: true });
    await writeFile(downloadEvidence, await readFile(join(downloads, "fixture.txt")));
    await browserCdp.close();
    const foregroundBefore = await evaluate<{ visibility: string; focused: boolean }>(
      page,
      "({visibility:document.visibilityState,focused:document.hasFocus()})",
    );
    const foregroundTargets = await browser.targets();
    await trace.phase("wheel-foreground-observation", {
      before: foregroundBefore,
      targets: foregroundTargets,
    });
    if (foregroundBefore.visibility !== "visible" || !foregroundBefore.focused)
      await page.send("Page.bringToFront");
    const foregroundAfter = await until(async () => {
      const value = await evaluate<{ visibility: string; focused: boolean }>(
        page,
        "({visibility:document.visibilityState,focused:document.hasFocus()})",
      );
      return value.visibility === "visible" && value.focused ? value : undefined;
    }, "original page foreground after popup and download");
    receipts.A7Foreground = {
      before: foregroundBefore,
      after: foregroundAfter,
      targets: foregroundTargets,
    };
    await trace.phase("wheel-and-bottom-control");
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: 900,
      y: 800,
      deltaX: 0,
      deltaY: 1400,
    });
    await until(() => evaluate<boolean>(page, "scrollY>500"), "trusted wheel scroll");
    await click(page, "#bottom");
    expect(await evaluate(page, "document.querySelector('#scroll-result').textContent")).toBe(
      "scrolled=true|trusted=true",
    );
    await trace.phase("full-page-screenshot");
    const layout = await page.send("Page.getLayoutMetrics");
    const screenshot = await page.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: {
        x: 0,
        y: 0,
        width: layout.cssContentSize.width,
        height: layout.cssContentSize.height,
        scale: 1,
      },
    });
    const bytes = Buffer.from(screenshot.data, "base64");
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(bytes.readUInt32BE(20)).toBeGreaterThan(1000);
    const image = resolve(receiptPath, "../native-full-page.png");
    await mkdir(resolve(image, ".."), { recursive: true });
    await writeFile(image, bytes);
    unsubscribe();
    receipts.A7 = {
      info: browser.info,
      targetId: page.targetId,
      popupId: popup.id,
      frameId: frame,
      image,
      download: downloadEvidence,
      eventMethods: [...new Set(events.map((event) => event.method))],
      requests: server.requests,
    };
    await trace.phase("session-cleanup");
    await browser.close();
  } finally {
    await trace.finish();
  }
});

test("A8 route adapter uses the frozen API; live route replay remains an independent gate", async () => {
  // tests/e2e type-checks this helper. A non-literal path keeps it out of this package's declaration
  // check, where TypeScript 7 refuses to write out the 250-line inferred return type of `connect`.
  const helperPath = new URL("../../../tests/e2e/cdp.ts", import.meta.url).href;
  const helper: { connect(port: number, targetId?: string): Promise<any> } = await import(
    helperPath
  );
  const browser = await launch();
  const target = await browser.page();
  const targetId = target.targetId;
  await target.release();
  const port = Number(new URL(browser.info.endpoint).port);
  const page = await helper.connect(port, targetId);
  try {
    await page.open(server.url);
    await page.clickAt("#name");
    await page.type("Route adapter");
    await page.click("Submit");
    expect(await page.textOf("#result")).toContain("Route adapter");
  } finally {
    await page.close();
    await browser.close();
  }
  receipts.A8 = {
    adapter: "trusted fixture journey passed",
    routeReplay:
      "UNPROVEN: parent runs journey:routes during quiet source window; original route-chaos assertions retained",
  };
  expect((await getProtocol(port).catch(() => ({ closed: true }))).closed).toBe(true);
});

test("A9 public callback evaluation preserves JSON, failures and transport ownership", async () => {
  const browser = await launch();
  const page = await browser.page({ url: server.url });
  await until(
    () =>
      page.evaluate(
        (url) =>
          location.href === new URL(url).href &&
          document.readyState === "complete" &&
          !!document.body,
        server.url,
      ),
    "callback fixture document ready",
  );
  const target = (await getTargets(browser.info.endpoint)).find(
    (item) => item.id === page.targetId,
  );
  expect(target?.webSocketDebuggerUrl).toBeTruthy();
  const direct = await connectCdp(target!.webSocketDebuggerUrl!);
  const title = await page.evaluate(() => document.title);
  // Exercise the guardian adapter against the real target; its control pipe cannot evaluate.
  const forwardedDirect = guardianClient({
    ...direct,
    evaluate: () => Promise.reject(new Error("Evaluation reached the guardian control pipe")),
    sendRaw: (method, params, options) => {
      expect(method).toBe("PeBrowser.forward");
      return direct.sendRaw(
        String(params?.method),
        params?.params as Record<string, unknown>,
        options,
      );
    },
  });
  try {
    for (const client of [page, direct, forwardedDirect]) {
      expect(await client.evaluate(() => "[native code]")).toBe("[native code]");
      const prototypeKey = JSON.parse('{"__proto__":{"marker":1}}') as {
        __proto__: { marker: number };
      };
      expect(
        await client.evaluate(
          (data) => ({
            own: Object.hasOwn(data, "__proto__"),
            marker: data.__proto__.marker,
          }),
          prototypeKey,
        ),
      ).toEqual({ own: true, marker: 1 });
      const shared = { value: 4 };
      expect(await client.evaluate((data) => data, { first: shared, second: shared })).toEqual({
        first: { value: 4 },
        second: { value: 4 },
      });
      expect(
        await client.evaluate(
          async (values: readonly [string, number]) => ({
            title: document.title,
            values,
            answer: await Promise.resolve(values[1] * 2),
          }),
          ["argument", 21] as const,
        ),
      ).toEqual({
        title: await page.evaluate(() => document.title),
        values: ["argument", 21],
        answer: 42,
      });
      await client.evaluate(() => {
        document.body.dataset.evaluationCount = "0";
        return null;
      });
      await expect(
        client.evaluate(() => {
          document.body.dataset.evaluationCount = String(
            Number(document.body.dataset.evaluationCount) + 1,
          );
          throw new Error("callback failure witness");
        }),
      ).rejects.toMatchObject({
        code: "EvaluationError",
        outcome: "unknown",
        message: expect.stringContaining("Error: callback failure witness"),
        data: {
          phase: "callback",
          exceptionDetails: {
            exception: { description: expect.stringContaining("callback failure witness") },
          },
        },
      });
      expect(await client.evaluate(() => document.body.dataset.evaluationCount ?? "")).toBe("1");
      await expect(
        client.evaluate(async () => {
          throw new Error("async rejection witness");
        }),
      ).rejects.toMatchObject({
        code: "EvaluationError",
        message: expect.stringContaining("async rejection witness"),
        outcome: "unknown",
      });
      await expect(
        client.evaluate(() => {
          throw "primitive throw witness";
        }),
      ).rejects.toMatchObject({
        code: "EvaluationError",
        message: expect.stringContaining("primitive throw witness"),
        outcome: "unknown",
      });
      const nodeCapture = "Node only";
      await expect(client.evaluate(() => nodeCapture)).rejects.toMatchObject({
        code: "EvaluationError",
        outcome: "unknown",
        message: expect.stringContaining("ReferenceError: nodeCapture is not defined"),
      });
      expect(await client.evaluate((capture) => capture, nodeCapture)).toBe(nodeCapture);
      // JavaScript callers can evade the static boundary; runtime checks still apply.
      const unsafe = client.evaluate.bind(client) as (
        callback: (...args: never[]) => unknown,
        ...args: unknown[]
      ) => Promise<unknown>;
      const cycle: Record<string, unknown> = {};
      cycle.self = cycle;
      const sparse = [1];
      sparse.length = 2;
      let hooks = 0;
      const getter = Object.defineProperty({}, "value", {
        enumerable: true,
        get() {
          hooks++;
          return 1;
        },
      });
      const toJSON = {
        toJSON() {
          hooks++;
          return {};
        },
      };
      for (const input of [
        undefined,
        () => 1,
        Symbol("input"),
        1n,
        NaN,
        Infinity,
        new Date(),
        cycle,
        sparse,
        { nested: undefined },
        getter,
        toJSON,
      ]) {
        await expect(
          unsafe(() => {
            document.body.dataset.evaluationCount = "invalid input dispatched";
            return null;
          }, input),
        ).rejects.toMatchObject({
          code: "SerializationError",
          outcome: "not-sent",
          data: { phase: "arguments", path: expect.any(String) },
        });
      }
      expect(hooks).toBe(0);
      expect(await client.evaluate(() => document.body.dataset.evaluationCount ?? "")).toBe("1");
      await expect(unsafe(Math.max)).rejects.toMatchObject({
        code: "SerializationError",
        outcome: "not-sent",
        data: { phase: "callback" },
      });
      await expect(unsafe((() => 1).bind(null))).rejects.toMatchObject({
        code: "SerializationError",
        outcome: "not-sent",
      });
      for (const callback of [
        () => undefined,
        () => ({ value: undefined }),
        () => ({ value: () => 1 }),
        () => new Date(),
        () => {
          const sparse = [1];
          sparse.length = 2;
          return sparse;
        },
        () => NaN,
        () => 1n,
        () => ({ [Symbol("result")]: 1 }),
        () => {
          const value: Record<string, unknown> = {};
          value.self = value;
          return value;
        },
        () => ({
          get value() {
            document.body.dataset.evaluationCount = "getter invoked";
            return 1;
          },
        }),
        () => ({
          toJSON() {
            document.body.dataset.evaluationCount = "toJSON invoked";
            return {};
          },
        }),
      ]) {
        await expect(unsafe(callback)).rejects.toMatchObject({
          code: "SerializationError",
          outcome: "unknown",
          data: { phase: "result", path: expect.any(String) },
        });
      }
      expect(await client.evaluate(() => document.body.dataset.evaluationCount ?? "")).toBe("1");
    }
    await direct.close();
    await expect(direct.evaluate(() => null)).rejects.toMatchObject({
      code: "Closed",
      outcome: "not-sent",
    });
    const targetId = page.targetId;
    await page.release();
    await expect(page.evaluate(() => null)).rejects.toMatchObject({
      code: "LeaseReleased",
      outcome: "not-sent",
    });
    const attached = await attachBrowser({ endpoint: browser.info.endpoint, home });
    sessions.add(attached);
    await remember(attached.info);
    try {
      const forwarded = await attached.page({ targetId });
      expect(
        await forwarded.evaluate((value) => ({ value, title: document.title }), "guardian"),
      ).toEqual({ value: "guardian", title });
      await forwarded.release();
    } finally {
      await attached.close();
    }
    const disconnected = await browser.page();
    await browser.disconnect();
    await expect(disconnected.evaluate(() => null)).rejects.toMatchObject({
      code: "Disconnected",
      outcome: "not-sent",
    });
    receipts.A9 = {
      info: browser.info,
      targetId,
      transports: ["page", "direct", "guardian"],
      callbackFailures: "returned errors and independent no-replay readback",
      localHooks: "not invoked",
    };
  } finally {
    await direct.close();
    await browser.close();
  }
});

test("A10 installed app exposes the overlay, resizes and uninstalls on stop", async () => {
  const profile = join(home, "app-profile");
  const url = server.url + "/app";
  const manifestId = server.url + "/pe-fixture-app";
  const viewport = { width: 960, height: 680 };
  const [info] = await cli(
    "launch",
    "--app",
    url,
    "--profile",
    profile,
    "--viewport",
    `${viewport.width}x${viewport.height}`,
    "--",
    // Chrome for Testing's branding infobar suppresses the window controls overlay.
    "--disable-infobars",
  );
  const browser = await connectBrowser(info.id, { home });
  sessions.add(browser);
  await remember(browser.info);
  expect(info.targetId).toBeTruthy();
  expect((await browser.targets()).find((target) => target.id === info.targetId)).toMatchObject({
    type: "page",
    url,
  });
  expect(await cli(info.id, "click", "--target", info.targetId, "--name", "Press")).toMatchObject([
    { outcome: "done" },
  ]);
  const page = await browser.page({ targetId: info.targetId });
  await expect(page.close()).rejects.toMatchObject({ code: "AppTargetReleaseOnly" });
  expect(await page.evaluate(() => document.querySelector("button")?.textContent ?? null)).toBe(
    "Pressed",
  );
  const readOverlay = () =>
    evaluate<{ visible: boolean; titlebarWidth: number; width: number; height: number }>(
      page,
      `({
        visible: navigator.windowControlsOverlay.visible,
        titlebarWidth: navigator.windowControlsOverlay.getTitlebarAreaRect().width,
        width: innerWidth,
        height: innerHeight,
      })`,
    );
  const initial = await readOverlay();
  expect(initial).toMatchObject({ visible: true, ...viewport });
  expect(initial.titlebarWidth).toBeGreaterThan(0);
  const { windowId, bounds } = (await browser.sendRaw("Browser.getWindowForTarget", {
    targetId: page.targetId,
  })) as { windowId: number; bounds: { width: number } };
  const width = 740;
  await browser.sendRaw("Browser.setWindowBounds", {
    windowId,
    bounds: { width: bounds.width + width - initial.width },
  });
  const resized = await until(async () => {
    const current = await readOverlay();
    return current.width === width ? current : null;
  }, "app innerWidth after raw resize");
  expect(resized.visible).toBe(true);
  expect(resized.titlebarWidth).toBeGreaterThan(0);
  await expect(browser.sendRaw("PWA.getOsAppState", { manifestId })).resolves.toMatchObject({
    badgeCount: expect.any(Number),
  });
  await browser.disconnect();
  const afterDisconnect = await connectBrowser(info.id, { home });
  try {
    // Reacquire the lease after the previous socket has been retired, then check the same page.
    const samePage = await until(
      () =>
        afterDisconnect.page({ targetId: page.targetId }).catch((error) => {
          if (error.code === "PageBusy") return null;
          throw error;
        }),
      "app lease released after its client disconnected",
    );
    expect(
      await samePage.evaluate(() => document.querySelector("button")?.textContent ?? null),
    ).toBe("Pressed");
    expect(alive(browser.info.pid)).toBe(true);
    await samePage.release();
  } finally {
    await afterDisconnect.disconnect();
  }
  expect(await cli("stop", info.id)).toEqual([{ id: info.id, closed: true }]);
  expect(await readSessionReceipt(info.receipt)).toMatchObject({
    status: "closed",
    appCleanup: { manifestId },
  });
  expect((await readSessionReceipt(info.receipt))?.appCleanup?.error).toBeUndefined();
  expect(await exists(join(profile, ".pe-browser-app"))).toBe(false);
  if (process.platform === "win32")
    expect(await windowsAppRegistrations(profile)).toEqual({ uninstall: [], shortcuts: [] });

  // Chrome exposes PWA registry queries over the debugging pipe.
  const reopened = await launch({ mode: "visible", profile, privateControl: true });
  try {
    await expect(reopened.sendRaw("PWA.getOsAppState", { manifestId })).rejects.toMatchObject({
      protocolCode: -32602,
      message: `Unknown web-app manifest id ${manifestId}`,
    });
  } finally {
    await reopened.close();
  }
  receipts.A10 = { info, manifestId, initial, resized, absentOnReopen: true };
});

test.skipIf(process.platform !== "win32")(
  "A10 keeper death sweeps Windows registrations and retained app recovers",
  async () => {
    const profile = join(home, "crashed-app-profile");
    const options = { app: server.url + "/app", profile, viewport: { width: 960, height: 680 } };
    const browser = await launch(options);
    const before = await until(async () => {
      const entries = await windowsAppRegistrations(profile);
      return entries.uninstall.length && entries.shortcuts.length ? entries : null;
    }, "Chrome registered the fixture app in Windows");
    // An earlier session can have used this PID. Validate this session's current
    // processes against its receipt before choosing the keeper to terminate.
    const owned = await remember(browser.info);
    const keeper = owned.find(({ pid }) => pid === browser.info.keeperPid);
    if (!keeper) throw new Error("Missing owned keeper process identity");
    expect(await rescueProcess(keeper)).toBe(true);
    await until(() => !alive(browser.info.guardianPid), "app guardian finished the crash sweep");
    const after = await windowsAppRegistrations(profile);
    expect(after).toEqual({ uninstall: [], shortcuts: [] });
    expect(await readFile(join(profile, ".pe-browser-app"), "utf8")).toBe(
      server.url + "/pe-fixture-app",
    );
    const recovered = await launch(options);
    try {
      expect(recovered.info.targetId).toBeTruthy();
    } finally {
      await recovered.close();
    }
    expect(await windowsAppRegistrations(profile)).toEqual({ uninstall: [], shortcuts: [] });
    receipts.A10Crash = { info: browser.info, before, after, recovered: recovered.info };
  },
);
