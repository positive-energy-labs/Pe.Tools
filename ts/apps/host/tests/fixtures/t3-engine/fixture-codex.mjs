import { createHash, randomUUID } from "node:crypto";
import { access, readdir, readFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const send = (message) => console.log(JSON.stringify(message));
const cwd = process.cwd();
const activeTurns = new Map();
const orchestration = new Map();
async function browserPolicyFixture(threadId) {
  const server = orchestration.get(threadId);
  if (!server) throw Error("T3 did not configure its direct MCP server");
  const client = new Client({ name: "fixture-codex-browser-policy", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.http_headers },
      }),
    );
    const { tools } = await client.listTools();
    const called = [
      { name: "preview_open", arguments: { url: "http://127.0.0.1:1/" } },
      { name: "t3_preview_list", arguments: {} },
    ];
    const results = [];
    for (const call of called) {
      try {
        const reply = await client.callTool(call);
        results.push({ name: call.name, refused: reply.isError === true, content: reply.content });
      } catch (error) {
        results.push({ name: call.name, refused: true, content: error.message });
      }
    }
    return JSON.stringify({
      results,
      discoverable: tools
        .filter(({ name }) => /^(?:t3_)?preview_/.test(name))
        .map(({ name }) => name),
    });
  } finally {
    await client.close();
  }
}
const fingerprint = (value) => (value ? createHash("sha256").update(value).digest("hex") : null);
async function delegateFixture(threadId, retiredId) {
  const server = orchestration.get(threadId);
  if (!server) return "T3 did not configure its delegation server";
  const client = new Client({ name: "fixture-codex-delegation", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.http_headers },
  });
  try {
    await client.connect(transport);
    if (retiredId) {
      const release = join(process.env.PE_TEST_CODEX_ROOT, "delegate-fixture-release");
      let released = false;
      for (let i = 0; i < 120 && !released; i++) {
        released = await access(release).then(
          () => true,
          () => false,
        );
        if (!released) await wait(100);
      }
      if (!released) throw Error("Fixture delegation was never released");
    }
    const refused = await client.callTool({
      name: "delegate_task",
      arguments: {
        task: "Must never start",
        target: { providerInstanceId: retiredId ?? "unmanaged-codex" },
      },
    });
    const accepted = await client.callTool({
      name: "delegate_task",
      arguments: { task: "Say PEA_FIXTURE", target: { driverKind: "codex" } },
    });
    return JSON.stringify({ refused, accepted });
  } finally {
    await client.close();
  }
}
let peaClient;
async function connectPea() {
  const config = await readFile(join(process.env.CODEX_HOME, "config.toml"), "utf8");
  const [, server, environment] = config.split(/^\[mcp_servers\.pea(?:\.env)?\]\r?$/m);
  const setting = (section, key) =>
    JSON.parse(
      section
        .split(/\r?\n/)
        .find((line) => line.startsWith(key + " = "))
        .slice(key.length + 3),
    );
  const client = new Client({ name: "fixture-codex", version: "1" });
  const transport = new StdioClientTransport({
    command: setting(server, "command"),
    args: setting(server, "args"),
    cwd: setting(server, "cwd"),
    env: {
      ...process.env,
      ...Object.fromEntries(
        environment
          .trim()
          .split(/\r?\n/)
          .map((line) => {
            const [name, value] = line.split(/ = (.*)/);
            return [name, JSON.parse(value)];
          }),
      ),
      PE_CONTEXT: "",
      PE_TOOLS_PRODUCT_HOME:
        process.env.PE_TEST_CODEX_PRODUCT_HOME ?? process.env.PE_TOOLS_PRODUCT_HOME,
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw Error(stderr.trim() || error.message);
  }
  return client;
}

async function browserFixture(threadId, turn, mode, argument) {
  const client = await (peaClient ??= connectPea());
  const { tools } = await client.listTools();
  const browser = tools.filter(({ name }) => name.startsWith("browser_")).map(({ name }) => name);
  const step = async (tool, args = {}) => {
    const item = {
      id: randomUUID(),
      type: "mcpToolCall",
      server: "pea",
      tool,
      status: "inProgress",
      arguments: args,
    };
    notify(threadId, "item/started", { turnId: turn.id, item, startedAtMs: Date.now() });
    const result = await client.callTool({
      name: tool,
      arguments: args,
      _meta: { "x-codex-turn-metadata": { thread_id: threadId, turn_id: turn.id } },
    });
    notify(threadId, "item/completed", {
      turnId: turn.id,
      completedAtMs: Date.now(),
      item: { ...item, status: result.isError ? "failed" : "completed", result },
    });
    const text = result.content.find(({ type }) => type === "text")?.text;
    if (result.isError) return { refused: true, text };
    return JSON.parse(text);
  };
  if (mode === "resume") {
    const resumed = await step("browser_resume", { handoff: argument });
    const snapshot = await step("browser_snapshot");
    await step("browser_close");
    return JSON.stringify({ resumed, snapshot });
  }
  const opened = await step("browser_open", { url: argument });
  let snapshot = await step("browser_snapshot");
  for (let n = 0; n < 10 && !snapshot.nodes?.length; n++) {
    await wait(100);
    snapshot = await step("browser_snapshot");
  }
  const protectedField =
    mode === "handoff"
      ? await step("browser_act", { action: "type", target: "#code", text: "fixture-invalid" })
      : undefined;
  if (mode === "reopen") {
    await step("browser_close");
    return JSON.stringify({ opened, snapshot });
  }
  const takeover = await step("browser_takeover", { reason: "sign-in" });
  const refused = await step("browser_act", { action: "navigate", url: argument });
  return JSON.stringify({ browser, opened, snapshot, protectedField, takeover, refused });
}

// One Pea tool call through the real Pea MCP stdio, as the live run (no window needed).
async function peDo(thread, { id: turn }, args) {
  const client = await (peaClient ??= connectPea());
  const _meta = { "x-codex-turn-metadata": { thread_id: thread, turn_id: turn } };
  const result = await client.callTool({ name: "pe_do", arguments: args, _meta });
  return result.content.find(({ type }) => type === "text")?.text ?? JSON.stringify(result);
}

async function writeWork(thread, { id: turn }, { expectedDocument, ...input }) {
  const client = await (peaClient ??= connectPea());
  const _meta = { "x-codex-turn-metadata": { thread_id: thread, turn_id: turn } };
  const read = await client.callTool({ name: "pe_find", arguments: {}, _meta });
  if (read.isError) throw Error(JSON.stringify(read));
  if (expectedDocument) {
    const reply = read.content.find(({ type }) => type === "text")?.text;
    if (JSON.parse(reply).defaultDocument !== expectedDocument)
      throw Error("Pea MCP did not see the composer's document as its default");
  }
  const result = await client.callTool({
    name: "pe_do",
    arguments: { key: "op:work.start", input },
    _meta,
  });
  return result.content.find(({ type }) => type === "text")?.text ?? JSON.stringify(result);
}

async function nativeWrite(threadId, turn, input) {
  const agentThreadId = randomUUID();
  const item = {
    id: randomUUID(),
    type: "subAgentActivity",
    kind: "started",
    agentThreadId,
    agentPath: "/root/fixture",
  };
  notify(threadId, "item/started", { turnId: turn.id, item, startedAtMs: Date.now() });
  const childTurn = { ...turn, id: randomUUID() };
  notify(agentThreadId, "turn/started", { turn: childTurn });
  try {
    return await writeWork(agentThreadId, childTurn, input);
  } finally {
    notify(agentThreadId, "turn/completed", { turn: { ...childTurn, status: "completed" } });
    notify(threadId, "item/completed", {
      turnId: turn.id,
      item: { ...item, kind: "completed" },
      completedAtMs: Date.now(),
    });
  }
}
const fixtureImage =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const notify = (threadId, method, body) => send({ method, params: { threadId, ...body } });
const thread = (id) => ({
  id,
  sessionId: id,
  preview: "",
  ephemeral: false,
  projectId: null,
  modelProvider: "openai",
  createdAt: 1,
  updatedAt: 1,
  status: { type: "idle" },
  path: null,
  cwd,
  cliVersion: "0.159.0",
  source: "cli",
  agentNickname: null,
  agentRole: null,
  gitInfo: null,
  name: null,
  turns: [],
});
const response = (threadId) => ({
  thread: thread(threadId),
  model: "o4-mini",
  modelProvider: "openai",
  serviceTier: null,
  cwd,
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandbox: { type: "dangerFullAccess" },
  reasoningEffort: null,
});
const finish = (threadId, turnId, status) => {
  const activeTurn = activeTurns.get(threadId);
  if (activeTurn?.id !== turnId) return;
  const turn = { ...activeTurn, status };
  activeTurns.delete(threadId);
  notify(threadId, "turn/completed", { turn });
};

// Substitute inference only. The command uses the live run exchange and the actual browser lease.
async function openRoute(thread, turn) {
  const services = join(process.env.PE_TEST_CODEX_ROOT, ".local-state", "state", "service");
  const names = (await readdir(services)).filter((name) => name.endsWith("-no-revit.json"));
  if (names.length !== 1) throw Error("Expected one isolated no-Revit host");
  const { port } = JSON.parse(await readFile(join(services, names[0]), "utf8"));
  const base = `http://127.0.0.1:${port}`;
  const request = async (path, body, auth) => {
    const response = await fetch(new URL(path, base), {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...auth },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, value: await response.json() };
  };
  const binding = await request(
    "/t3/context",
    { kind: "codex", thread, turn },
    {
      "x-pe-t3-secret": process.env.PE_T3_SIDECAR_SECRET,
    },
  );
  if (binding.status !== 200) throw Error(`Run exchange returned ${binding.status}`);
  const auth = { "x-pe-context": binding.value.context };
  // The host opens the Place and sets its field itself; no window acknowledges either (ADR 0063).
  const route = "/pe/route-view/pods";
  const opened = await request(`${route}/open`, { thread: "self" }, auth);
  if (opened.status !== 200 || !opened.value.ok) throw Error(`Open returned ${opened.status}`);
  const set = await request(
    `${route}/set`,
    { thread: "self", place: opened.value.place.id, patch: { runs: JSON.stringify("pod") } },
    auth,
  );
  if (set.status !== 200 || !set.value.ok) throw Error(`Set returned ${set.status}`);
  return `route-cutover-rendered ${opened.value.place.id}`;
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      reply({
        userAgent: "pe-fixture-codex/0.159.0",
        codexHome: cwd,
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform === "win32" ? "windows" : "linux",
      });
      break;
    case "account/read":
      reply({
        account:
          (await access(join(process.env.PE_TEST_CODEX_ROOT, "fixture-signed-out")).then(
            () => true,
            () => false,
          )) || process.env.PE_TEST_CODEX_NO_ACCOUNT
            ? null
            : process.env.OPENAI_API_KEY
              ? { type: "apiKey" }
              : { type: "chatgpt", email: "fixture@example.test", planType: "plus" },
        requiresOpenaiAuth: false,
      });
      break;
    case "model/list":
      reply({
        data: [
          { model: "o4-mini", displayName: "Fixture Mini" },
          { model: "fixture-alternate", displayName: "Fixture Alternate" },
        ].map(({ model, displayName }) => ({
          id: model,
          model,
          displayName,
          description: displayName,
          hidden: false,
          isDefault: model === "o4-mini",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts:
            model === "o4-mini"
              ? ["medium", "high"].map((reasoningEffort) => ({
                  reasoningEffort,
                  description: reasoningEffort,
                }))
              : [],
          additionalSpeedTiers: model === "o4-mini" ? ["fast"] : [],
        })),
        nextCursor: null,
      });
      break;
    case "skills/list":
      reply({
        data: (params?.cwds ?? []).map((cwd) => ({
          cwd,
          errors: [],
          skills: [
            {
              name: "fixture-review",
              path: join(cwd, ".agents", "skills", "fixture-review", "SKILL.md"),
              description: "Review fixture context",
              scope: "repo",
              enabled: true,
            },
            {
              name: "disabled-review",
              path: join(cwd, ".agents", "skills", "disabled-review", "SKILL.md"),
              description: "Disabled fixture skill",
              scope: "repo",
              enabled: false,
            },
          ],
        })),
      });
      break;
    case "thread/start": {
      const threadId = randomUUID();
      orchestration.set(threadId, params.config?.["mcp_servers.t3-code-direct"]);
      reply(response(threadId));
      break;
    }
    case "thread/resume":
      orchestration.set(params.threadId, params.config?.["mcp_servers.t3-code-direct"]);
      reply(response(params.threadId));
      break;
    case "turn/start": {
      const { threadId } = params;
      const turn = {
        id: randomUUID(),
        items: [],
        itemsView: "notLoaded",
        status: "inProgress",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      };
      activeTurns.set(threadId, turn);
      reply({ turn });
      notify(threadId, "turn/started", { turn });
      const write = params.input
        ?.flatMap(({ text }) => text?.split(/\r?\n/) ?? [])
        .find((line) => /^fixture-((native-)?write|pe-do) /.test(line));
      if (!params.input?.some(({ text }) => text?.includes("Keep running")))
        setTimeout(async () => {
          if (activeTurns.get(threadId)?.id !== turn.id) return;
          if (
            params.input?.some(({ text }) =>
              text?.split(/\r?\n/).some((line) => line.trim() === "fixture-refuse-credit"),
            )
          ) {
            activeTurns.delete(threadId);
            notify(threadId, "turn/completed", {
              turn: {
                ...turn,
                status: "failed",
                error: {
                  message: "Quota exceeded. Check your plan and billing details.",
                  codexErrorInfo: "usageLimitExceeded",
                  additionalDetails: null,
                },
              },
            });
            return;
          }
          const composerProbe = params.input?.some(({ text }) =>
            text?.includes("composer-evidence"),
          );
          const laneEvidence = params.input?.some(({ text }) => text?.includes("lane-evidence"));
          const delegationProbe = params.input?.find(({ text }) =>
            text?.startsWith("delegate-evidence"),
          );
          const browserPrompt = params.input?.find(({ text }) =>
            text?.startsWith("fixture-browser "),
          );
          const browserHandback = params.input
            ?.map(({ text }) =>
              /^I handed the browser back to you\. Call browser_resume with handoff ([a-f0-9-]+)/.exec(
                text,
              ),
            )
            .find(Boolean);
          const hasCommand = (command) =>
            params.input?.some(({ text }) => text?.split("\n\nViewer at Send (", 1)[0] === command);
          let browserResult;
          if (browserPrompt || browserHandback) {
            const [, mode, argument] = browserPrompt?.text.split(/\s+/) ?? [
              "fixture-browser",
              "resume",
              browserHandback[1],
            ];
            browserResult = await browserFixture(threadId, turn, mode, argument).catch(
              (error) => `Browser fixture failed: ${error.message}`,
            );
          }
          const text =
            browserResult ??
            (params.input?.some(({ text }) => text?.startsWith("browser-policy-evidence"))
              ? await browserPolicyFixture(threadId).catch(
                  (error) => `Browser policy fixture failed: ${error.message}`,
                )
              : delegationProbe
                ? await delegateFixture(threadId, delegationProbe.text.split(" ")[1]).catch(
                    (error) => `Delegation fixture failed: ${error.message}`,
                  )
                : laneEvidence
                  ? JSON.stringify({
                      pid: process.pid,
                      args: process.env.PE_TEST_CODEX_ARGV,
                      sqlite: process.env.CODEX_SQLITE_HOME,
                      home: process.env.CODEX_HOME,
                      key: fingerprint(process.env.OPENAI_API_KEY),
                      anthropicKey: fingerprint(process.env.ANTHROPIC_API_KEY),
                      anthropicToken: fingerprint(process.env.ANTHROPIC_AUTH_TOKEN),
                    })
                  : composerProbe
                    ? JSON.stringify({
                        effort: params.effort,
                        tier: params.serviceTier,
                        input: params.input,
                      })
                    : write
                      ? await (
                          write.startsWith("fixture-pe-do ")
                            ? peDo
                            : write.startsWith("fixture-native-write ")
                              ? nativeWrite
                              : writeWork
                        )(threadId, turn, JSON.parse(write.slice(write.indexOf(" ") + 1))).catch(
                          (error) => `Fixture MCP failed: ${error.message}`,
                        )
                      : params.input?.some(
                            ({ type, url }) => type === "image" && url === fixtureImage,
                          )
                        ? `PEA_FIXTURE_IMAGE shell=${process.env.PE_AGENT_SHELL}`
                        : hasCommand("route-cutover-open")
                          ? await openRoute(threadId, turn.id).catch(
                              (error) => `Fixture route command failed: ${error.message}`,
                            )
                          : params.input?.some(
                                ({ text }) => text === "Inspect the retained elements",
                              )
                            ? "Review 11001 and 11002. Example `11003`; [11004](https://example.invalid/element)."
                            : hasCommand("pid")
                              ? `PID=${process.pid}`
                              : hasCommand("route-cutover-pages")
                                ? "[See the readiness breakdown](/pages/chadds-duct-readiness/)\n\n[See the detail](/pages/chadds-duct-detail/?scope=all#airflow)\n\n[External reference](https://example.invalid/reference)"
                                : "PEA_FIXTURE");
          if (activeTurns.get(threadId)?.id !== turn.id) return;
          const itemId = randomUUID();
          const item = { id: itemId, type: "agentMessage", text: "", phase: null };
          notify(threadId, "item/started", { turnId: turn.id, item });
          notify(threadId, "item/agentMessage/delta", {
            turnId: turn.id,
            itemId,
            delta: text,
          });
          notify(threadId, "item/completed", {
            turnId: turn.id,
            item: { ...item, text },
          });
          if (!browserPrompt?.text.startsWith("fixture-browser stop "))
            finish(threadId, turn.id, "completed");
        }, 2_000);
      break;
    }
    case "turn/steer":
      reply({ turnId: activeTurns.get(params.threadId)?.id });
      break;
    case "turn/interrupt":
      reply({});
      setTimeout(() => finish(params.threadId, params.turnId, "interrupted"), 2_000);
      break;
    default:
      reply({});
  }
}
