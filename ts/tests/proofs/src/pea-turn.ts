import { openBrowser, gestures, type GestureTarget } from "@pe/browser";
import { randomInt } from "node:crypto";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, globSync, mkdirSync, mkdtempSync, openSync } from "node:fs";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { buildLab, hash, MODELS, run } from "./pea-lab.ts";

const HELP = `pea-turn --hold JOB --model sol|sonnet --ask "..." [--ask "..."] --out DIR
         [--file PATH] [--stop-after SECONDS] [--between COMMAND] [--minutes 10]
pea-turn --receipts runs.json --out DIR

Types each ask into one chat of a throwaway T3 whose only extra tools are Pea's, waits for the end of
each, and writes DIR/trace.json with the engine's own transcript beside it. JOB is a fleet job running
hold.proof.ts. The page is opened again before each later ask. --stop-after presses the chat's Stop that
long after the first ask's first committing run starts. --between runs a shell command before each later ask and waits for
it; if it fails, no more is asked. --receipts joins an older trace to a Host's
receipts, for a hold that writes them only when it ends.`;

const { values: args } = parseArgs({
  options: {
    hold: { type: "string" },
    model: { type: "string" },
    ask: { type: "string", multiple: true, default: [] },
    receipts: { type: "string" },
    "stop-after": { type: "string" },
    between: { type: "string" },
    out: { type: "string" },
    file: { type: "string", multiple: true, default: [] },
    minutes: { type: "string", default: "10" },
    help: { type: "boolean", short: "h", default: false },
  },
});
const loose = z.looseObject({});
type Row = z.infer<typeof loose>;
const json = (text: string) => loose.parse(JSON.parse(text));
const jsonl = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(json);
const at = (value: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((here, key) => (here as Record<string, unknown> | undefined)?.[key], value);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const rows = (value: unknown) => (Array.isArray(value) ? (value as Row[]) : []);
const whole = (content: string) => {
  try {
    return rows(JSON.parse(content));
  } catch {
    return undefined;
  }
};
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
  lane: z.string().default("dev"),
  commit: z.string().optional(),
  harness: z.string().optional(),
  addinCommit: z.string().nullish(),
  buildStamp: z.string().nullish(),
  runs: z.string().optional(),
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
  const view = `-S ${host} capture -s ${session} -b ${block} --trim --unwrap`;
  const screen = run("rex", ...view.split(" "));
  const said = (what: string) =>
    screen.split("\n").findLast((each) => each.startsWith(`HOLD ${what} `));
  const line = said("ready");
  if (!line)
    throw Error(`Job ${job} holds nothing yet. Its last line: ${screen.split("\n").at(-1)}`);
  const installed = said("identity");
  const loaded = installed && json(installed.slice("HOLD identity ".length));
  const ready = readySchema.parse({
    ...(loaded && {
      lane: "installed",
      commit: loaded.head,
      harness: loaded.harness,
      addinCommit: at(loaded, "loaded", "commit"),
      buildStamp: loaded.build,
    }),
    ...json(line.slice("HOLD ready ".length)),
  });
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

function readThread(database: string) {
  if (!existsSync(database)) return undefined;
  const db = new DatabaseSync(database, { readOnly: true });
  const payloads = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((row) => json(String(row.payload_json)));
  try {
    const turns = payloads(
      "SELECT payload_json FROM orchestration_v2_projection_runs ORDER BY rowid",
    );
    const items = payloads(
      `SELECT i.payload_json FROM orchestration_v2_projection_turn_items i
       JOIN orchestration_v2_turn_item_positions p USING (thread_id, turn_item_id) ORDER BY p.ordinal`,
    );
    return { turns, items };
  } finally {
    db.close();
  }
}

type Lab = Awaited<ReturnType<typeof buildLab>>;
type Browser = Awaited<ReturnType<typeof openBrowser>>;
async function openChat(browser: Browser, lab: Lab, url: string) {
  const pair = `auth pairing create --base-dir ${lab.base} --ttl 5m --base-url ${url} --json`;
  const pairing = json(lab.t3(...pair.split(" ")));
  const page = await browser.page({ url: String(pairing.pairUrl), create: true });
  return { page, hand: gestures(page) };
}

async function typeAsk(
  { hand }: Awaited<ReturnType<typeof openChat>>,
  ask: string,
  files: string[],
) {
  const box: GestureTarget = { role: "textbox", name: /^Message / };
  await until("the empty chat box", 30_000, () => hand.locate(box).catch(() => undefined));
  const typed = await hand.type(box, ask);
  if (files.length) await hand.upload("input[type=file]", files).then(() => delay(3_000));
  const sent = await hand.click({ role: "button", name: "Submit message" });
  if (typed.outcome !== "done" || sent.outcome !== "done")
    throw Error(`The ask was not sent: ${JSON.stringify({ typed, sent })}`);
}

const isRun = ({ toolName }: Row) => /\.run$|__run$/.test(String(toolName));
const done = ({ status }: Row) => /completed|failed|cancelled|interrupted/.test(String(status));
const seconds = (turn: Row) =>
  (Date.parse(text(turn.completedAt) ?? new Date().toISOString()) -
    Date.parse(String(turn.startedAt))) /
  1000;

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

const strings = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : value && typeof value === "object"
      ? Object.values(value).flatMap(strings)
      : [];
function toldBeforeTheAsk(entries: Row[], instructions: string) {
  const answered = entries.findIndex(
    ({ type, payload }) =>
      type === "assistant" ||
      (type === "response_item" &&
        (/reasoning|call/.test(String(at(payload, "type"))) ||
          at(payload, "role") === "assistant")),
  );
  const said = strings(entries.slice(0, answered < 0 ? undefined : answered));
  const parts = said.flatMap(
    (each) => /^<(t3_code_product_\d+)>([^]*)<\/\1>$/.exec(each)?.[2] ?? [],
  );
  const told = parts.length ? parts.join("") : said.some((each) => each.includes(instructions));
  return told === true ? hash(instructions) : told && hash(told);
}

const pick = (row: Row | undefined, keys: string) =>
  Object.fromEntries(keys.split(" ").map((key) => [key, row?.[key]]));
const OWN = /^cs:Pe\.Revit\.Scripting\.Context\./;
function describe(id: string, receipt: Row | undefined) {
  if (!receipt) return { runId: id, unjoined: true };
  const code = String(receipt.failureClass);
  const symbols = z.array(z.string()).parse(receipt.referencedSymbols ?? []);
  const kind = /COMPILATION/.test(code) ? "compile" : /RUNTIME/.test(code) ? "runtime" : code;
  return {
    ...pick(receipt, "runId language mode status effect member durationMs imports invokedCalls"),
    ...(receipt.status !== "succeeded" && { failure: { kind, error: receipt.error } }),
    libraries: symbols.filter((each) => !OWN.test(each)),
    rawRevit: receipt.rawRevit ?? [],
  };
}

async function receiptsFor(hold: Hold, ids: Set<string>, root: string) {
  if (!ids.size || !hold.runs) return new Map<string, Row>();
  const file = join(root, "runs.json");
  const source = `${hold.host}:${hold.runs.replaceAll("\\", "/")}`;
  const read = async () => {
    run("rex", "-S", hold.host, "cp", source, file);
    const kept = whole(readFileSync(file, "utf8"));
    if (!kept) return false;
    const all = new Map(kept.map((each) => [String(each.runId), each]));
    return [...ids].every((id) => all.get(id) && all.get(id)!.status !== "running") && all;
  };
  return until("the Host's receipts", 15_000, read).catch((reason) => {
    console.error(String(reason));
    return new Map<string, Row>();
  });
}

async function drive(hold: Hold, name: keyof typeof MODELS, asks: string[], out: string) {
  mkdirSync(out, { recursive: true });
  const root = mkdtempSync("/tmp/pea-turn-");
  const chosen = MODELS[name];
  if (!hold.commit) throw Error("The hold does not say which commit it runs");
  const lab = await buildLab(root, hold.commit, hold.mcp, chosen);
  const port = randomInt(20_000, 30_000);
  const url = `http://127.0.0.1:${port}`;
  const work = join(root, "workspace");
  const clean = Object.entries(process.env).filter(([key]) => !/^(T3|CLAUDE|CODEX)/.test(key));
  const serve = `serve --host 127.0.0.1 --port ${port} --base-dir ${lab.base} --no-browser ${work}`;
  const log = openSync(join(out, "t3.log"), "w");
  const server = spawn(process.execPath, [lab.bin, ...serve.split(" ")], {
    cwd: work,
    detached: true,
    stdio: ["ignore", log, log],
    env: {
      ...Object.fromEntries(clean),
      ...lab.environment,
      T3CODE_TELEMETRY_ENABLED: "false",
    },
  });
  const slug = join(homedir(), ".claude/projects", work.replace(/[^a-zA-Z0-9]/g, "-"));
  const browser = await openBrowser({ home: join(root, "browser"), mode: "headless" });
  try {
    await until("the throwaway T3", 90_000, () =>
      fetch(`${url}/_t3/`).then(
        async (page) => page.ok && !(await page.text()).includes("Starting T3 Code"),
        () => false,
      ),
    );
    const chat = await openChat(browser, lab, url);
    const database = join(lab.base, "userdata/statev2.sqlite");
    const read = () => readThread(database) ?? { turns: [], items: [] };
    const limit = Number(args.minutes) * 60_000;
    let stopped: { outcome: string; midWrite: boolean; at: string } | undefined;
    const between: { startedAt: string; endedAt: string; said: string }[] = [];
    let inTime = true;
    for (const [index, ask] of asks.entries()) {
      if (index && args.between) {
        const startedAt = new Date().toISOString();
        const said = run("bash", "-c", args.between);
        between.push({ startedAt, endedAt: new Date().toISOString(), said });
      }
      if (index) await chat.page.send("Page.reload", {});
      await typeAsk(chat, ask, index ? [] : args.file.map((each) => resolve(each)));
      if (!index && args["stop-after"]) {
        const writing = (item: Row) =>
          isRun(item) && !done(item) && at(item, "input", "mode") === "commit";
        await until("a committing run", limit, async () => read().items.some(writing));
        await delay(Number(args["stop-after"]) * 1_000);
        await chat.hand.shot(join(out, "before-stop.png"));
        const midWrite = read().items.some(writing);
        const pressed = await chat.hand.click({ role: "button", name: "Stop generation" });
        stopped = {
          outcome: pressed.outcome,
          midWrite,
          at: new Date().toISOString(),
        };
      }
      const over = async () => read().turns.length > index && read().turns.every(done);
      inTime &&= await until("the turn", limit, over).catch(() => false);
      await delay(1_500);
      await chat.hand.shot(join(out, index ? `chat-${index + 1}.png` : "chat.png"));
    }
    const { turns, items } = read();
    const turn = turns.at(-1)!;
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
      isRun(step)
        ? /runId\\*":\s*\\*"([0-9a-f-]{36})/.exec(JSON.stringify(step.output ?? step))?.[1]
        : undefined;
    const receipts = await receiptsFor(
      hold,
      new Set(steps.flatMap((step) => runOf(step) ?? [])),
      root,
    );
    const entries = transcripts[0] ? jsonl(transcripts[0]) : [];
    const opening = {
      build: hash(lab.instructions),
      told: toldBeforeTheAsk(entries, lab.instructions),
    };
    const calls = steps.map((step, index) => {
      const id = runOf(step);
      return {
        n: index + 1,
        tool: step.toolName ?? step.type,
        ...pick(step, "status input"),
        run: id ? describe(id, receipts.get(id)) : undefined,
        ...(!id && step.status !== "completed" && { output: step.output }),
      };
    });
    const trace = {
      asks: items
        .filter(({ type }) => type === "user_message")
        .map((each) => pick(each, "text createdBy creationSource attachments")),
      requested: chosen,
      ran: { model: engine.model, effort: engine.effort },
      host: pick(hold, "commit lane harness"),
      addin: pick(hold, "addinCommit buildStamp match launchId"),
      document: hold.document,
      ended: inTime ? turn.status : `stopped after ${args.minutes} min`,
      seconds: seconds(turn),
      turns: turns.map((each) => ({ status: each.status, seconds: seconds(each) })),
      stopPressed: stopped,
      between: args.between && { command: args.between, ran: between },
      tokens: engine.tokens,
      instructions: opening,
      runtime: lab.runtime,
      clean:
        opening.told === opening.build &&
        engine.held.servers.includes("mcp__pea") &&
        engine.held.servers.every((each) => /^mcp__(pea|t3[-_]code)$/.test(each)) &&
        !engine.held.instructionFiles.length,
      held: engine.held,
      calls,
      claim: items.findLast(({ type }) => type === "assistant_message")?.text,
      said: items.filter(({ type }) => type === "assistant_message").map((each) => each.text),
      errors: items.filter(({ type }) => type === "error").map(({ failure }) => failure),
    };
    writeFileSync(join(out, "trace.json"), JSON.stringify(trace, null, 2));
    const count = (key: string) => calls.filter(({ run }) => run && key in run).length;
    console.log(
      `${String(trace.ended)} in ${trace.seconds} s, ${calls.length} calls, ${count("failure")} failed runs, ${count("unjoined")} without a receipt, clean=${trace.clean}\n${String(trace.claim)}\n${join(out, "trace.json")}`,
    );
  } finally {
    await browser.close().catch(() => {});
    if (server.pid) process.kill(-server.pid, "SIGTERM");
    await delay(2_000);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    rmSync(slug, { recursive: true, force: true });
  }
}

function joinReceipts(file: string, out: string) {
  const path = join(out, "trace.json");
  const trace = json(readFileSync(path, "utf8"));
  const kept = new Map(rows(whole(readFileSync(file, "utf8"))).map((r) => [String(r.runId), r]));
  const calls = rows(trace.calls).map((call) => {
    const id = text(at(call, "run", "runId"));
    return id && kept.has(id) ? { ...call, run: describe(id, kept.get(id)) } : call;
  });
  writeFileSync(path, JSON.stringify({ ...trace, calls }, null, 2));
  console.log(
    `${calls.filter((call) => at(call, "run", "unjoined")).length} runs without a receipt`,
  );
}

if (args.receipts && args.out) joinReceipts(args.receipts, resolve(args.out));
else if (args.help || !args.hold) console.log(HELP);
else {
  const model = z.enum(["sol", "sonnet"]).parse(args.model);
  const asks = z.array(z.string().min(1)).min(1).parse(args.ask);
  await drive(await openHold(args.hold), model, asks, resolve(z.string().min(1).parse(args.out)));
}
