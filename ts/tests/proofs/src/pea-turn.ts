import { openBrowser, gestures, type GestureTarget } from "@pe/browser";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync } from "node:fs";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";

const HELP = `pea-turn --hold JOB --model sol|sonnet --ask "..." --out DIR [--minutes 10]

Types one ask into a throwaway T3 whose only extra tools are Pea's, waits for the end, and writes
DIR/trace.json with the engine's own transcript beside it. JOB is a fleet job running hold.proof.ts.`;

const { values: args } = parseArgs({
  options: {
    hold: { type: "string" },
    model: { type: "string" },
    ask: { type: "string" },
    out: { type: "string" },
    minutes: { type: "string", default: "10" },
    help: { type: "boolean", short: "h", default: false },
  },
});
const MODELS = {
  sol: { instance: "sol", model: "gpt-6.2-sol" },
  sonnet: { instance: "sonnet", model: "claude-sonnet-5-6" },
} as const;
const T3_SERVERS = ["t3-code", "t3-code-direct"];
const loose = z.looseObject({});
type Row = z.infer<typeof loose>;
const json = (text: string) => loose.parse(JSON.parse(text));
const jsonl = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(json);
const at = (value: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((here, key) => (here as Record<string, unknown> | undefined)?.[key], value);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const rows = (value: unknown) => (Array.isArray(value) ? (value as Row[]) : []);
const run = (command: string, ...argv: string[]) =>
  execFileSync(command, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const listening = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(2_000) }).then(
    () => true,
    () => false,
  );
async function until<T>(what: string, ms: number, look: () => Promise<T | undefined | false>) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(500)) {
    const found = await look();
    if (found) return found;
  }
  throw Error(`Timed out after ${ms / 1000} s waiting for ${what}`);
}

const readySchema = z.object({
  port: z.number(),
  launchId: z.string(),
  match: z.string(),
  commit: z.string(),
  buildStamp: z.string().nullish(),
  runs: z.string(),
  document: z.object({ key: z.string(), path: z.string() }),
  until: z.string(),
});
async function openHold(job: string) {
  const state = json(
    readFileSync(join(homedir(), ".local/state/fleet/desk", job, "state.json"), "utf8"),
  );
  const [host, session, block] = z
    .tuple([z.string(), z.string(), z.string()])
    .parse([state.host, state.session, state.block]);
  const screen = run(
    "rex",
    "-S",
    host,
    "capture",
    "-s",
    session,
    "-b",
    block,
    "--trim",
    "--unwrap",
  );
  const line = screen.split("\n").findLast((each) => each.startsWith("HOLD ready "));
  if (!line)
    throw Error(`Job ${job} holds nothing yet. Its last line: ${screen.split("\n").at(-1)}`);
  const ready = readySchema.parse(JSON.parse(line.slice("HOLD ready ".length)));
  const url = `http://127.0.0.1:${ready.port}`;
  if (!(await listening(url))) {
    const forward = `${ready.port}:127.0.0.1:${ready.port}`;
    spawn("rex", ["-S", host, "forward", "new", "-s", session, "-L", forward], {
      detached: true,
      stdio: "ignore",
    }).unref();
    await until("the tunnel to the held Host", 20_000, () => listening(url));
  }
  return { ...ready, mcp: `${url}/pe/mcp`, host };
}
type Hold = Awaited<ReturnType<typeof openHold>>;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

function engineHomes(root: string, mcp: string, { instance, model }: { [key: string]: string }) {
  const settings = json(readFileSync(join(homedir(), ".t3/userdata/settings.json"), "utf8"));
  const gateway = at(settings, "providerInstances", "fleet-aperture-codex");
  for (const folder of ["t3/userdata", "home", "codex", "workspace"])
    mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(
    join(root, "codex/config.toml"),
    T3_SERVERS.map(
      (name) => `[mcp_servers.${name}]\nenabled = false\nurl = "http://127.0.0.1:1"\n`,
    ).join(""),
  );
  mkdirSync(join(root, "workspace/.claude"));
  writeFileSync(
    join(root, "workspace/.claude/settings.json"),
    JSON.stringify({ deniedMcpServers: T3_SERVERS.map((serverName) => ({ serverName })) }),
  );
  const base = join(root, "t3");
  const added = run(
    "t3",
    "project",
    "add",
    "--base-dir",
    base,
    "--title",
    "pea",
    join(root, "workspace"),
  );
  const project = /project ([0-9a-f-]{36})/.exec(added)?.[1];
  if (!project) throw Error(`t3 project add said: ${added}`);
  const variable = (name: string, value: string) => ({ name, value, sensitive: false });
  const path = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  const providerInstances = {
    sol: {
      driver: "codex",
      displayName: "Sol",
      enabled: true,
      config: {
        homePath: join(root, "codex"),
        binaryPath: run("mise", "which", "codex"),
        launchArgs: at(gateway, "config", "launchArgs"),
        customModels: [MODELS.sol.model],
      },
      environment: [
        ...rows(at(gateway, "environment")),
        variable("HOME", join(root, "home")),
        variable("PATH", path),
      ],
    },
    sonnet: {
      driver: "claudeAgent",
      displayName: "Sonnet",
      enabled: true,
      config: { launchArgs: "--setting-sources project" },
      environment: [variable("ENABLE_CLAUDEAI_MCP_SERVERS", "false")],
    },
  };
  const defaultModelSelection = { instanceId: instance, model, options: [] };
  writeFileSync(
    join(base, "userdata/settings.json"),
    JSON.stringify({
      providerInstances,
      mcpServers: { pea: { enabled: true, transport: { type: "http", url: mcp, headers: [] } } },
      projectSettingsOverrides: { [project]: { defaultModelSelection } },
    }),
    { mode: 0o600 },
  );
  return base;
}

function readThread(database: string) {
  if (!existsSync(database)) return undefined;
  const db = new DatabaseSync(database, { readOnly: true });
  const payloads = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((row) => json(String(row.payload_json)));
  try {
    const turn = payloads(
      "SELECT payload_json FROM orchestration_v2_projection_runs ORDER BY rowid DESC LIMIT 1",
    )[0];
    const items = payloads(
      `SELECT i.payload_json FROM orchestration_v2_projection_turn_items i
       JOIN orchestration_v2_turn_item_positions p USING (thread_id, turn_item_id) ORDER BY p.ordinal`,
    );
    return turn && { turn, items };
  } finally {
    db.close();
  }
}

async function typeAsk(base: string, url: string, ask: string) {
  const pairing = json(
    run(
      "t3",
      "auth",
      "pairing",
      "create",
      "--base-dir",
      base,
      "--ttl",
      "5m",
      "--base-url",
      url,
      "--json",
    ),
  );
  const browser = await openBrowser({ home: join(base, "../browser"), mode: "headless" });
  const page = await browser.page({ url: String(pairing.pairUrl), create: true });
  const hand = gestures(page);
  const box: GestureTarget = { role: "textbox", name: /^Message New thread/ };
  await until("the empty chat box", 30_000, () => hand.locate(box).catch(() => undefined));
  const typed = await hand.type(box, ask);
  const sent = await hand.click({ role: "button", name: "Submit message" });
  if (typed.outcome !== "done" || sent.outcome !== "done")
    throw Error(`The ask was not sent: ${JSON.stringify({ typed, sent })}`);
  return { browser, hand };
}

function readSol(entries: Row[]) {
  const payloads = entries.map((entry) => ({ kind: entry.type, body: loose.parse(entry.payload) }));
  const state = payloads.find(
    ({ kind, body }) => kind === "world_state" && at(body, "state", "tools"),
  )?.body;
  const context = payloads.findLast(({ kind }) => kind === "turn_context")?.body;
  const usage = payloads.findLast(({ kind }) => kind === "token_usage_record")?.body;
  return {
    model: at(usage, "model") ?? at(context, "model"),
    effort: at(context, "effort"),
    tokens: at(usage, "thread_token_usage"),
    held: {
      tools: Object.keys(at(state, "state", "top_level_tools", "tools") ?? {}).concat(
        Object.keys(at(state, "state", "top_level_tools", "exec") ?? {}),
      ),
      servers: Object.keys(at(state, "state", "tools") ?? {}).filter((n) => n.startsWith("mcp__")),
      skills: [
        ...(text(at(state, "state", "host_skills", "body")) ?? "").matchAll(/^- ([\w-]+):/gm),
      ].map(([, name]) => name!),
      instructionFiles: Object.keys(at(state, "state", "agents_md") ?? {}),
    },
  };
}

function readSonnet(entries: Row[]) {
  const attached = (kind: string) =>
    entries.map((entry) => entry.attachment).filter((each) => at(each, "type") === kind);
  const requests = entries.filter(({ type }) => type === "api-request");
  const wire = entries
    .filter(({ type }) => type === "api-request-shape")
    .flatMap((entry) => rows(at(entry, "shape", "tools")).map(({ name }) => String(name)));
  const deferred = attached("deferred_tools_delta").flatMap(
    (each) => at(each, "addedNames") as string[],
  );
  const tools = [...new Set([...wire, ...deferred])];
  return {
    model: at(requests[0], "params", "model"),
    effort: at(requests[0], "params", "output_config", "effort"),
    tokens: at(
      entries.findLast(({ type }) => type === "cost-state"),
      "modelUsage",
    ),
    held: {
      tools,
      servers: [...new Set(tools.flatMap((name) => /^mcp__.+?(?=__)/.exec(name)?.[0] ?? []))],
      skills: attached("skill_listing").flatMap((each) =>
        [...String(at(each, "content")).matchAll(/^- ([\w:-]+):/gm)].map(([, name]) => name!),
      ),
      instructionFiles: attached("instructions").flatMap((each) =>
        rows(at(each, "files")).map(({ path }) => String(path)),
      ),
    },
  };
}

const FAILURES: Record<string, string> = {
  SCRIPT_COMPILATION_FAILED: "compile",
  SCRIPT_RUNTIME_FAILED: "runtime",
};
const OWN = /^cs:Pe\.Revit\.Scripting\.Context\./;
function describe(id: string, receipt: Row | undefined) {
  if (!receipt) return { runId: id, receipt: "missing from the Host" };
  const { language, mode, status, effect, member, failureClass, error, durationMs } = receipt;
  const symbols = (receipt.referencedSymbols ?? []) as string[];
  return {
    runId: id,
    language,
    mode,
    status,
    effect,
    member,
    durationMs,
    ...(status !== "succeeded" && {
      failure: { kind: FAILURES[String(failureClass)] ?? failureClass, error },
    }),
    libraries: [
      ...((receipt.imports ?? []) as string[]),
      ...symbols.filter((each) => !OWN.test(each)),
    ],
    invoked: receipt.invokedCalls,
    rawRevit: receipt.rawRevit ?? [],
  };
}

async function receiptsFor(hold: Hold, ids: Set<string>, root: string) {
  const file = join(root, "runs.json");
  const source = `${hold.host}:${hold.runs.replaceAll("\\", "/")}`;
  const read = async () => {
    run("rex", "-S", hold.host, "cp", source, file);
    const all = new Map(
      z
        .array(loose)
        .parse(JSON.parse(readFileSync(file, "utf8")))
        .map((each) => [String(each.runId), each]),
    );
    return [...ids].every((id) => all.get(id) && all.get(id)!.status !== "running") && all;
  };
  return until("the Host's receipts", 15_000, read).catch((reason) => {
    console.error(String(reason));
    return new Map<string, Row>();
  });
}

async function drive(hold: Hold, name: keyof typeof MODELS, ask: string, out: string) {
  const root = mkdtempSync("/tmp/pea-turn-");
  const chosen = MODELS[name];
  const base = engineHomes(root, hold.mcp, chosen);
  const url = `http://127.0.0.1:${await freePort()}`;
  const clean = Object.entries(process.env).filter(([key]) => !/^(T3|CLAUDE|CODEX)/.test(key));
  const server = spawn(
    "t3",
    [
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      new URL(url).port,
      "--base-dir",
      base,
      "--no-browser",
      join(root, "workspace"),
    ],
    {
      cwd: join(root, "workspace"),
      detached: true,
      stdio: "ignore",
      env: { ...Object.fromEntries(clean), T3CODE_TELEMETRY_ENABLED: "false" },
    },
  );
  const slug = join(
    homedir(),
    ".claude/projects",
    join(root, "workspace").replace(/[^a-zA-Z0-9]/g, "-"),
  );
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  mkdirSync(out, { recursive: true });
  try {
    await until("the throwaway T3", 40_000, () => listening(url));
    const typed = await typeAsk(base, url, ask);
    browser = typed.browser;
    const database = join(base, "userdata/statev2.sqlite");
    const over = async () =>
      /completed|failed|cancelled|interrupted/.test(String(readThread(database)?.turn.status));
    const inTime = await until("the turn", Number(args.minutes) * 60_000, over).catch(() => false);
    await delay(1_500);
    await typed.hand.shot(join(out, "chat.png"));
    const { turn, items } = readThread(database)!;
    const transcripts = globSync(
      name === "sol" ? join(root, "codex/sessions/**/*.jsonl") : join(slug, "*.jsonl"),
    ).sort();
    for (const file of transcripts) copyFileSync(file, join(out, `${name}-${basename(file)}`));
    const engine = (name === "sol" ? readSol : readSonnet)(
      transcripts[0] ? jsonl(transcripts[0]) : [],
    );
    const steps = items.filter(
      ({ type, input }) => /tool|command/.test(String(type)) && input !== "Preparing workspace",
    );
    const runOf = (step: Row) =>
      /\.run$|__run$/.test(String(step.toolName))
        ? /runId\\*":\s*\\*"([0-9a-f-]{36})/.exec(JSON.stringify(step.output ?? step))?.[1]
        : undefined;
    const receipts = await receiptsFor(
      hold,
      new Set(steps.flatMap((step) => runOf(step) ?? [])),
      root,
    );
    const calls = steps.map((step, index) => {
      const id = runOf(step);
      return {
        n: index + 1,
        tool: step.toolName ?? step.type,
        status: step.status,
        input: step.input,
        ...(id
          ? { run: describe(id, receipts.get(id)) }
          : step.status === "completed"
            ? {}
            : { output: step.output }),
      };
    });
    const typedAs = items.find(({ type }) => type === "user_message");
    const trace = {
      ask: {
        text: text(typedAs?.text),
        createdBy: typedAs?.createdBy,
        source: typedAs?.creationSource,
      },
      requested: chosen,
      ran: { model: engine.model, effort: engine.effort },
      host: { commit: hold.commit, lane: "dev" },
      addin: { buildStamp: hold.buildStamp, match: hold.match, launchId: hold.launchId },
      document: hold.document,
      ended: inTime ? turn.status : `stopped after ${args.minutes} min`,
      seconds:
        (Date.parse(text(turn.completedAt) ?? new Date().toISOString()) -
          Date.parse(String(turn.startedAt))) /
        1000,
      tokens: engine.tokens,
      clean:
        engine.held.servers.length > 0 &&
        engine.held.servers.every((each) => each === "mcp__pea") &&
        !engine.held.instructionFiles.length,
      held: engine.held,
      calls,
      claim: items.findLast(({ type }) => type === "assistant_message")?.text,
      errors: items.filter(({ type }) => type === "error").map(({ failure }) => failure),
    };
    writeFileSync(join(out, "trace.json"), JSON.stringify(trace, null, 2));
    const failed = calls.filter(
      (call) => "run" in call && call.run && "failure" in call.run,
    ).length;
    console.log(
      `${String(trace.ended)} in ${trace.seconds} s, ${calls.length} calls, ${failed} failed runs, clean=${trace.clean}\n${String(trace.claim)}\n${join(out, "trace.json")}`,
    );
  } finally {
    await browser?.close().catch(() => {});
    if (server.pid) process.kill(-server.pid, "SIGTERM");
    await delay(2_000);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    rmSync(slug, { recursive: true, force: true });
  }
}

if (args.help || !args.hold) console.log(HELP);
else {
  const model = z.enum(["sol", "sonnet"]).parse(args.model);
  const [ask, out] = z.tuple([z.string().min(1), z.string().min(1)]).parse([args.ask, args.out]);
  await drive(await openHold(args.hold), model, ask, resolve(out));
}
