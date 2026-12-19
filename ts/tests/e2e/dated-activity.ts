// From ts/apps/host with T3CODE_PE_DIR pointing to a built p3 checkout:
// pnpm run test:activity
// The app imports come after isolation. No provider, designer data, Revit or desktop Tray.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Cookies } from "effect/http";
import { exited, wait } from "./owned-runtime.ts";

const p3 = process.env.T3CODE_PE_DIR;
assert(p3, "Set T3CODE_PE_DIR to a built p3 checkout");
assert.equal(process.cwd(), resolve(import.meta.dirname, "../../apps/host"));
for (const key of [
  "PE_HOST_RUNTIME_ROOT",
  "PE_TOOLS_HOST_SERVICE_NAME",
  "PE_TOOLS_HOST_BASE_URL",
  "PE_CONTEXT",
  "PE_AGENT_SHELL",
  "PE_TEST_HOME_ROOT",
  "PE_SERVICE_LEASE_PATH",
])
  assert(!process.env[key], key);
for (const key of Object.keys(process.env)) if (key.startsWith("T3CODE_")) delete process.env[key];
const root = mkdtempSync(resolve("../../../.artifacts/dated-activity-"));
console.log(
  "drive",
  root,
  "p3",
  p3,
  "revision",
  execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
);
for (const [name, folder] of Object.entries({
  PE_TOOLS_PRODUCT_HOME: "home",
  PE_TOOLS_SHARED_ROOT: "firm",
  LOCALAPPDATA: "local",
  APPDATA: "app",
  HOME: "profile",
  XDG_CONFIG_HOME: "config",
  XDG_DATA_HOME: "data",
  XDG_CACHE_HOME: "cache",
})) {
  const dir = join(root, folder);
  mkdirSync(dir);
  process.env[name] = dir;
}
Object.assign(process.env, { PE_LANE: "dev", PE_DEV_NO_REVIT: "1", PE_DEV_NO_TRAY: "1" });
const { resolveDesktopHostConfig, desktopPeDbPath } =
  await import("../../apps/host/src/desktop-config.ts");
const { ActivityHistory } = await import("../../apps/host/src/activity.ts");
const { HostFacts } = await import("../../apps/host/src/host-facts.ts");
const { RevitObservations } = await import("../../apps/host/src/revit-observations.ts");
const { openPeDb } = await import("../../packages/host-internal/src/sqlite/pe-db.ts");
const { spool, basis, local1, local2, lifetime } =
  await import("../../apps/host/tests/sync-spool-fixtures.ts");
const { importSyncSpool } = await import("../../apps/host/src/sync-handoff.ts");
const { adoptTerminalContext, discoverHostBaseUrl } =
  await import("../../packages/product-catalog/src/node/host-config.ts");
const { contextFetch } = await import("../../packages/runtime/src/invocation-context.ts");
const { documentKeySchema, shellActivity } = await import("@pe/host-contracts/agent");
const clientModules = createRequire(resolve("../../packages/mcps/package.json"));
const { Client, StreamableHTTPClientTransport } = clientModules("@modelcontextprotocol/client");
const { StdioClientTransport } = clientModules("@modelcontextprotocol/client/stdio");
const cfg = resolveDesktopHostConfig();
const dbFile = desktopPeDbPath(cfg);
assert(dbFile.startsWith(root + sep));
assert.equal(cfg.revit, false);
process.env.PE_TOOLS_HOST_SERVICE_NAME = cfg.serviceName;
const title = "private-" + randomUUID();
const marker = "局所-" + randomUUID();
const check = (text: string) => {
  assert(!text.includes(title), "title disclosure");
  assert(!text.includes(marker), "private response or diagnostic escaped");
};
const spills = () =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.parentPath.endsWith(sep + "tool-output"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
const fromMs = Date.UTC(2026, 1, 1, 10);
const args = { fromMs, toMs: fromMs + 60000 };
const denseKey = documentKeySchema.parse(
  String.raw`doc:C:\Projects\2026\North\Campus\Buildings\A\Design\BIM\MEP\機械\Model.rvt`,
);
const ps = { pid: 17, processStartMs: fromMs - 30000 };
const session = randomUUID();
const db = openPeDb(dbFile);
const recorder = new ActivityHistory(db);
const facts = new HostFacts(() => db, Date.now);
const revit = new RevitObservations(facts, recorder);
let sequence = 0;
function line(ms: number, kind: "foreground" | "locked" | "idle", app = "Revit") {
  const event =
    kind === "locked"
      ? { kind }
      : { kind, lastInputMs: fromMs + ms, ...(kind === "foreground" ? { ...ps, app, title } : {}) };
  recorder.line(
    JSON.stringify({ source: "tray", session, sequence: ++sequence, at: fromMs + ms, event }),
  );
}
try {
  line(0, "foreground");
  line(10000, "foreground");
  for (const [index, key] of [local1, local2].entries())
    await revit.native(
      {
        source: "revit",
        at: fromMs + 5000 + index,
        target: { key, fence: { ...basis(1).fence, openId: "open-" + index } },
        event: { kind: "view", viewId: String(5 + index) },
      },
      ps,
    );
  line(15000, "idle");
  line(20000, "idle");
  line(25000, "locked");
  line(30000, "locked");
  line(35000, "foreground", "Mail");
  line(45000, "foreground", "Mail");
  const at = fromMs + 70000;
  recorder.line(
    JSON.stringify({
      source: "tray",
      session,
      sequence: ++sequence,
      at,
      event: { kind: "foreground", app: "Revit", ...ps, title: "", lastInputMs: at },
    }),
  );
  for (let i = 0; i < 600; i++)
    recorder.observe({
      source: "revit",
      at,
      target: { key: denseKey, fence: basis(1).fence },
      event: { kind: "view", viewId: String(1 + i) },
      ...ps,
    });
  // Under 16k as row JSON, over 20k once MCP text escapes the quotes again.
  recorder.observe({
    source: "revit",
    at: at + 1,
    target: { key: local1, fence: { ...basis(1).fence, openId: marker + '"'.repeat(7000) } },
    event: { kind: "active" },
    ...ps,
  });
} finally {
  await facts.close();
  db.close();
}
const spoolRoot = join(root, "spool"),
  syncAt = fromMs + 18500;
const id = spool(spoolRoot, {
  at: new Date(syncAt).toISOString(),
  after: basis(8, local2),
  status: "cancelled",
});
await lifetime(dirname(dbFile), importSyncSpool(spoolRoot));
const pruneDb = openPeDb(dbFile);
const expiry = new HostFacts(() => pruneDb, Date.now, undefined, { page: 1, retainFacts: 0 }, 0);
try {
  const before = expiry.read(0).entries.filter((e) => e.event.kind === "document-sync");
  assert.equal(before.length, 1);
  assert(before[0].event.kind === "document-sync");
  assert.equal(before[0].event.id, id);
  await expiry.flush();
  const pruned = expiry.read(0);
  assert.equal(pruned.gap, true);
  assert.equal(pruned.entries.filter((e) => e.event.kind === "document-sync").length, 0);
  console.log("retention removed publication via HostFacts, occurrence still due", id);
} finally {
  await expiry.close();
  pruneDb.close();
}
let observedVersion: string | undefined;

// An independent connection checks private storage before boot and after shutdown.
function inspect() {
  const sql = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const count = sql
      .prepare("SELECT COUNT(*) AS n FROM kv WHERE ns=? AND instr(value,?) > 0")
      .get("private_activity", title)?.n;
    assert.equal(count, 2);
    if (observedVersion) {
      let domains = 0;
      for (const { name } of sql
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all()) {
        const q = (x: unknown) => '"' + String(x).replaceAll('"', '""') + '"';
        const columns = sql.prepare("SELECT name FROM pragma_table_info(?)").all(name);
        const expression = columns
          .map(({ name }) => "instr(CAST(" + q(name) + " AS TEXT),$needle)>0")
          .join(" OR ");
        const scope = name === "kv" ? "ns!='private_activity' AND " : "";
        const match = sql.prepare(
          `SELECT COUNT(*) AS n FROM ${q(name)} WHERE ${scope}(${expression})`,
        );
        assert.equal(match.get({ needle: title })?.n, 0);
        assert.equal(match.get({ needle: marker })?.n, 0);
        assert.equal(match.get({ needle: observedVersion })?.n, 0);
        domains++;
      }
      console.log(
        "pe.db tables checked, no private title or answer version outside recorder",
        domains,
      );
    }
    return sql.prepare("SELECT COUNT(*) AS n FROM kv WHERE ns='private_activity'").get()?.n;
  } finally {
    sql.close();
  }
}
const before = inspect();
const peaArgs = ["--import", "tsx", "../pea/src/main.ts"];
const cli = (...a: string[]) => {
  const text = execFileSync(process.execPath, [...peaArgs, ...a], {
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 16000000,
  });
  check(text);
  return JSON.parse(text.slice(text.search(/^[{[]/m)));
};
function activityArm(input: {
  anyOf: Array<{
    properties: { read: { const: string }; args: { properties: Record<string, unknown> } };
  }>;
}) {
  const arm = input.anyOf.find((s) => s.properties.read.const === shellActivity.key);
  assert(arm?.properties.args.properties.fromMs);
  assert(arm.properties.args.properties.toMs);
  return arm.properties.read.const;
}
const launch = spawn(
  process.execPath,
  [
    "scripts/run-t3-pe.ts",
    "--t3-dir",
    p3,
    "--base-dir",
    join(root, "p3"),
    "--no-revit",
    "--no-tray",
    "--no-web",
  ],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
for (const stream of [launch.stdout, launch.stderr])
  stream.on("data", (chunk) => (output += chunk));
try {
  const base = await wait(
    async () => discoverHostBaseUrl() ?? undefined,
    "p3 claim",
    60000,
    () => launch.exitCode !== null,
  );
  console.log("ready", base, cfg.serviceName, dbFile);
  const query = "yesterday activity time entries";
  const choices = cli("find", query, "--json");
  const match = choices[0];
  console.log("cli discovery", match?.key, match?.needs);
  assert.equal(match.key, "route:reads.value");
  const input = { read: activityArm(match.input), args };
  const req = join(root, "request.json");
  writeFileSync(req, JSON.stringify({ body: input }));
  const response = cli("host", "call", "--key", "http:reads.value", "--request-file", req);
  const answer = shellActivity.data.parse(response.value);
  observedVersion = answer.version;
  const shell = spawnSync(
    process.execPath,
    [...peaArgs, "host", "call", "--key", "http:reads.value", "--request-file", req],
    { env: { ...process.env, PE_AGENT_SHELL: "1" }, encoding: "utf8", timeout: 60000 },
  );
  const deniedShell = shell.stdout + shell.stderr;
  check(deniedShell);
  assert(
    shell.status !== 0 &&
      !deniedShell.includes(local1) &&
      /403|local desktop|activity.local-only/.test(deniedShell),
  );
  console.log("agent shell refused", shell.status);
  console.log("cli shape", Object.keys(response), answer?.coverage);
  assert.equal(answer.coverage.hostFacts, "gap");
  assert.equal(answer.coverage.foregroundMs, 20000);
  assert.equal(answer.coverage.excludedMs, 10000);
  assert.equal(answer.coverage.unknownMs, 30000);
  assert.deepEqual(
    answer.rows.filter((r) => r.source === "revit").map((r) => r.target.key),
    [local1, local2],
  );
  assert.deepEqual(
    answer.rows.filter((r) => r.source === "sync").map((r) => [r.id, r.at]),
    [[id, syncAt]],
  );
  assert.deepEqual(
    answer.rows.flatMap((r) =>
      r.source === "attention" && r.event.kind === "foreground" ? [r.event.app] : [],
    ),
    ["Revit", "Mail"],
  );
  assert(!JSON.stringify(answer).includes('"title"'));
  const post = async (headers: Record<string, string>, body: unknown = input, send = fetch) => {
    const res = await send(base + "/pe/reads/value", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    check(text);
    return { status: res.status, problem: res.headers.get("x-pe-refusal"), data: JSON.parse(text) };
  };
  const denied = (res: Awaited<ReturnType<typeof post>>) => {
    assert.equal(res.status, 403);
    assert(!res.data.value);
    assert(!JSON.stringify(res).includes(local1));
  };
  denied(await post({}));
  console.log("anonymous refused", 403);
  await adoptTerminalContext();
  const localCli = await post({}, input, contextFetch);
  assert.deepEqual(localCli.data.value, answer);
  const forwarded = { "x-forwarded-for": "192.0.2.1" };
  const browserHeaders = { origin: base, "x-pe-runtime-service": cfg.serviceName };
  const fromBrowser = await post(browserHeaders, input, contextFetch);
  denied(fromBrowser);
  assert.equal(fromBrowser.problem, "context.unknown");

  // Keep the cookie jar confined to this disposable Host.
  let cookies = Cookies.empty;
  const client = () => ({ cookie: Cookies.toCookieHeader(cookies) });
  const navigate = (path: string, extra: Record<string, string> = {}) =>
    new Promise<{ status: number | undefined; issued: boolean }>((resolve, reject) =>
      get(
        base + path,
        {
          headers: {
            ...client(),
            ...extra,
            accept: "text/html",
            "sec-fetch-site": "none",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
        (r) => {
          r.resume();
          const issued = Cookies.fromSetCookie(r.headers["set-cookie"] ?? []);
          cookies = Cookies.merge(cookies, issued);
          resolve({ status: r.statusCode, issued: !Cookies.isEmpty(issued) });
        },
      ).on("error", reject),
    );
  assert.deepEqual(await navigate("/find"), { status: 200, issued: true });
  const browser = { ...client(), ...browserHeaders };
  assert.deepEqual((await post(browser)).data.value, answer);

  // Start fresh with just a p3 owner session, then change transport in the same session.
  cookies = Cookies.empty;
  await wait(
    async () => (await navigate("/pe/sign-in")).issued || undefined,
    "p3 auth binding",
    30000,
  );
  {
    const control = await post(
      { ...client(), ...forwarded },
      { read: "host.resource", args: { kind: "host-status" } },
    );
    console.log("authenticated forwarded owner control", control.status);
    assert.equal(control.status, 200);
    denied(await post(client()));
    denied(await post({ ...client(), ...forwarded }));
    const mixed = await post(client(), input, contextFetch);
    denied(mixed);
    assert.equal(mixed.problem, "activity.local-only");
    console.log("terminal with verified p3 owner", mixed.status, mixed.problem);
    const forwardedTerminal = await post({ ...client(), ...forwarded }, input, contextFetch);
    denied(forwardedTerminal);
    assert.equal(forwardedTerminal.problem, "context.unknown");
    console.log(
      "terminal admitted alone and refused with browser headers, another principal or forwarding",
    );

    assert.deepEqual(await navigate("/find", forwarded), { status: 200, issued: false });
    denied(await post({ ...client(), ...browserHeaders }));
    assert.deepEqual(await navigate("/find"), { status: 200, issued: true });
    const direct = { ...client(), ...browserHeaders };
    const remote = { ...direct, ...forwarded };
    const local = await post(direct);
    assert.equal(local.status, 200);
    assert.deepEqual(local.data.value, answer);
    const refusedOwner = await post(remote);
    denied(refusedOwner);
    console.log("forwarded owner activity refusal", refusedOwner.status, refusedOwner.problem);
    assert.equal(refusedOwner.problem, "activity.local-only");
    assert.match(JSON.stringify(refusedOwner.data), /local desktop/);
    assert.match(JSON.stringify(refusedOwner.data), /trusts processes on this machine/);
    const both = await Promise.all([post(remote), post(direct), post(remote), post(direct)]);
    for (const i of [0, 2]) denied(both[i]);
    for (const i of [1, 3]) assert.deepEqual(both[i].data.value, answer);
    console.log(
      "only direct navigation issued a cookie, concurrent forwarded/direct decisions",
      both.map((r) => r.status),
    );
  }
  const external = new Client({ name: "disposable-external", version: "1" });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(base + "/pe/mcp"));
    await external.connect(transport);
    for (const name of ["pe_read", "pe_do"]) {
      const refused = await external.callTool({
        name,
        arguments: { key: match.key, input },
      });
      const text = JSON.stringify(refused);
      check(text);
      assert(refused.isError);
      assert(!text.includes(local1));
      assert(!text.includes("foregroundMs"));
      assert(/refus|grant|unknown capability|human-only/i.test(text));
      console.log("external denied", name);
    }
    await transport.terminateSession();
  } finally {
    await external.close();
  }
  const pea = new Client({ name: "disposable-owner", version: "1" });
  try {
    await pea.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...peaArgs, "mcp", "--host", base],
        env: process.env,
        cwd: process.cwd(),
      }),
    );
    let largestReadBytes = 0;
    const tool = async (name: string, args: unknown) => {
      const result = await pea.callTool({ name, arguments: args });
      const text = result.content[0].text;
      check(text);
      if (name === "pe_read")
        largestReadBytes = Math.max(largestReadBytes, Buffer.byteLength(JSON.stringify(result)));
      assert(!result.isError, text.startsWith("activity.size") ? "unexpected activity.size" : name);
      const json = JSON.parse(text);
      console.log("tool", name, "chars", text.length, "spill", !!json.spilled);
      if (json.spilled) {
        assert(name === "pe_find");
        assert(resolve(json.path).startsWith(root + sep));
        const full = readFileSync(json.path, "utf8");
        check(full);
        return JSON.parse(full);
      }
      return json;
    };
    const find = await tool("pe_find", { query, limit: 1 });
    const row = find.matches[0];
    assert.equal(row.key, match.key);
    assert.equal(row.needs, "nothing");
    const arm = activityArm(row.input);
    const beforeReads = spills();
    const read = await tool("pe_read", {
      key: row.key,
      input: { read: arm, args },
    });
    assert.equal(read.ok, true);
    assert.deepEqual(read.result.value, answer);
    console.log(
      "pe_read = CLI = browser = terminal HTTP",
      true,
      "observations",
      answer.rows.length,
      "sync",
      id,
    );
    const dense = { fromMs: fromMs + 70000, toMs: fromMs + 70001 };
    let after;
    const views = [];
    let version;
    do {
      const page = shellActivity.data.parse(
        (
          await tool("pe_read", {
            key: row.key,
            input: { read: input.read, args: { ...dense, after } },
          })
        ).result.value,
      );
      assert.equal(page.asOfMs, dense.toMs);
      if (page.next) {
        assert.equal(page.next.asOfMs, page.asOfMs);
        assert(page.next.offset > (after?.offset ?? 0));
      }
      assert.equal(page.coverage.unknownMs, 1);
      assert.equal(page.coverage.foregroundMs, 0);
      if (version) assert.equal(page.version, version);
      version = page.version;
      for (const r of page.rows)
        if (r.source === "revit" && r.event.kind === "view") {
          assert.equal(r.target.key, denseKey);
          views.push(r.event.viewId);
        }
      after = page.next;
    } while (after);
    assert.deepEqual(
      views,
      Array.from({ length: 600 }, (_, i) => String(i + 1)),
    );
    const minimumHeadroomBytes = 3000;
    console.log(
      "600 ordered Windows-path views, zero time attributed, largest MCP bytes",
      largestReadBytes,
    );
    assert(largestReadBytes <= 20_000 - minimumHeadroomBytes);

    const oversize = { read: arm, args: { fromMs: dense.toMs, toMs: dense.toMs + 1 } };
    const malformed = { read: arm, args: { ...args, [marker + "x".repeat(22000)]: true } };
    // Refuse the single escaped row at the reader. MCP must also suppress large Host diagnostics.
    const rejected = await post(browser, oversize);
    assert.equal(rejected.status, 413);
    assert.equal(rejected.data.error.details.problem, "activity.size");
    console.log(
      "single escaped observation refused by Host",
      rejected.status,
      rejected.data.error.details.problem,
    );
    const direct = await fetch(base + "/pe/reads/value", {
      method: "POST",
      headers: { "content-type": "application/json", ...browser },
      body: JSON.stringify(malformed),
    });
    assert.equal(direct.status, 400);
    const directText = await direct.text();
    assert(directText.includes(marker) && !directText.includes(title));
    assert(Buffer.byteLength(JSON.stringify(directText)) > 20000);
    for (const name of ["pe_read", "pe_do"]) {
      for (const body of [oversize, malformed]) {
        for (const input of [body, JSON.stringify(body)]) {
          const response = await pea.callTool({ name, arguments: { key: row.key, input } });
          const wire = JSON.stringify(response);
          check(wire);
          assert(response.isError && wire.length < 300);
          assert(!/spilled|tool-output|foregroundMs|\bhead\b/.test(wire));
          // pe_do currently directs queries to pe_read before evaluation.
          if (name === "pe_read")
            assert.match(wire, body === oversize ? /activity.size/ : /Invalid activity/);
        }
      }
    }
    assert.deepEqual(spills(), beforeReads);
    console.log(
      "oversized observation and diagnostic refused without files or excerpts, both tool and input forms",
    );
  } finally {
    await pea.close();
  }
} finally {
  launch.kill("SIGTERM");
  await exited(launch, 20000);
  check(output);
  if (observedVersion) assert(!output.includes(observedVersion));
  console.log("host stopped", launch.exitCode, launch.signalCode, "title-free logs", true);
  assert.equal(launch.exitCode, 0);
  assert.equal(inspect(), before);
  let scanned = 0;
  for (const path of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!path.isFile() || !/(\.jsonl?|\.log|\.txt|\.ndjson)$/.test(path.name)) continue;
    const contents = readFileSync(join(path.parentPath, path.name), "utf8");
    check(contents);
    if (observedVersion) assert(!contents.includes(observedVersion));
    scanned++;
  }
  console.log("sentinel and answer version absent from JSON, text and logs", scanned);
}

// Keep failures for local diagnosis. Drop the isolated homes after a clean stop.
rmSync(root, { recursive: true });
