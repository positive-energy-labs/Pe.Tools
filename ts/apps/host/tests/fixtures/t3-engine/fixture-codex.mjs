import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

// The installation probe asks for help before opening an interactive app-server.
if (process.env.PE_TEST_CODEX_ARGV === "app-server --help") {
  console.log("Usage: codex app-server");
  process.exit(0);
}

const send = (message) => console.log(JSON.stringify(message));
const cwd = process.cwd();
const cliVersion = process.env.PE_TEST_CODEX_VERSION ?? "0.159.0";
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
/** One message holding each kind of link Pea writes, the chat one naming a real delegated child. */
async function linkKinds(threadId) {
  const server = orchestration.get(threadId);
  if (!server) return "T3 did not configure its delegation server";
  const client = new Client({ name: "fixture-codex-links", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: server.http_headers },
  });
  try {
    await client.connect(transport);
    const accepted = await client.callTool({
      name: "delegate_task",
      arguments: { task: "Say PEA_FIXTURE", target: { driverKind: "codex" } },
    });
    const child = /t3-thread:\/\/v2\/[^\s)<>"\\]+/.exec(JSON.stringify(accepted))?.[0];
    if (!child) return `No thread link in ${JSON.stringify(accepted)}`;
    return [
      `- [Child audit](<${child}>)`,
      "- [Readiness Page](/pages/chadds-duct-readiness/)",
      "- [External reference](https://example.invalid/reference)",
      "- [pe_read-fixture.json](</C:/Users/fixture/AppData/Local/Positive Energy/Pe.Tools/scratch/tool-output/pe_read-fixture.json>)",
      "- [Malformed thread](t3-thread://v2/env-only)",
      `- [Elsewhere](<${child.replace(/^t3-thread:\/\/v2\/[^/]+/, "t3-thread://v2/other-env")}>)`,
      "- [Families](/families?prompt=x&target=C%3A%2Fevil.rvt#detail)",
      "- ![Remote chart](https://example.invalid/pixel.png)",
      "- [report](</C:/scratch/report%E2%80%AEnosj.exe>)",
    ].join("\n");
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
      // The isolated host replaces PATH for engine discovery. Give the fixture MCP its vetted tools.
      PATH: [process.env.PE_TEST_CODEX_TOOL_PATH, process.env.PATH].filter(Boolean).join(delimiter),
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

async function browserFixture(threadId, turn, url) {
  const client = await (peaClient ??= connectPea());
  const call = (name, args = {}) =>
    client.callTool({
      name,
      arguments: args,
      _meta: { "x-codex-turn-metadata": { thread_id: threadId, turn_id: turn.id } },
    });
  if (url === "takeover") await call("browser_open", { url: "http://browser.fixture/" });
  const result =
    url === "takeover"
      ? await call("browser_takeover", { reason: "sign-in" })
      : url === "resume"
        ? await call("browser_resume")
        : url === "snapshot"
          ? await call("browser_snapshot")
          : await call("browser_open", { url });
  return result.content.find(({ type }) => type === "text")?.text;
}

// One Pea tool call through the real Pea MCP stdio, as the live run (no window needed). It is a
// transcript tool item as Codex reports one: started, then completed or failed with its result.
// Codex 0.162 and later name the call in its metadata by the item's own id (`callId`,
// `codex-rs/core/src/mcp_tool_call.rs`); `named: false` is an earlier Codex that does not.
async function peDo(thread, { id: turn }, args, named = true) {
  const client = await (peaClient ??= connectPea());
  const id = randomUUID();
  const _meta = {
    "x-codex-turn-metadata": { thread_id: thread, turn_id: turn },
    ...(named ? { callId: id } : {}),
  };
  const item = {
    id,
    type: "mcpToolCall",
    server: "pea",
    tool: "pe_do",
    arguments: args,
    status: "inProgress",
    result: null,
    error: null,
  };
  notify(thread, "item/started", { turnId: turn, item, startedAtMs: Date.now() });
  const result = await client.callTool({ name: "pe_do", arguments: args, _meta });
  notify(thread, "item/completed", {
    turnId: turn,
    item: {
      ...item,
      status: result.isError ? "failed" : "completed",
      result: { content: result.content, structuredContent: null },
    },
    completedAtMs: Date.now(),
  });
  // The reply names no link: the transcript's own record is what opens the Page.
  return args.kind === "page"
    ? "PEA_FIXTURE_PAGE"
    : (result.content.find(({ type }) => type === "text")?.text ?? JSON.stringify(result));
}

async function peFindAfterInterrupt(thread, turn) {
  const client = await (peaClient ??= connectPea());
  const result = await client.callTool({
    name: "pe_find",
    arguments: {},
    _meta: { "x-codex-turn-metadata": { thread_id: thread, turn_id: turn } },
  });
  if (result.isError) throw Error(JSON.stringify(result));
  return "PEA_TOOL_OK";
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
  cliVersion,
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
  const places = await request("/pe/places", undefined, auth);
  if (places.status !== 200) throw Error(`Places returned ${places.status}`);
  const { hostStart, ticket } = places.value;
  const opened = await request(
    `${route}/open`,
    { thread: "self", requestId: randomUUID(), hostStart, ticket },
    auth,
  );
  if (opened.status !== 200 || !opened.value.ok) throw Error(`Open returned ${opened.status}`);
  const set = await request(
    `${route}/set`,
    { thread: "self", place: opened.value.place.id, patch: { runs: "pod" } },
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
    case "initialize": {
      // T3 waits for a fresh model catalog when it probes a signed-in Codex.
      const codexHome = join(process.env.PE_TEST_CODEX_ROOT, "model-catalog");
      await mkdir(codexHome, { recursive: true });
      await writeFile(
        join(codexHome, "models_cache.json"),
        JSON.stringify({ fetched_at: new Date().toISOString() }),
      );
      reply({
        userAgent: `pe-fixture-codex/${cliVersion}`,
        codexHome,
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform === "win32" ? "windows" : "linux",
      });
      break;
    }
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
        .find((line) => /^fixture-((native-)?write|pe-do(-unnamed)?) /.test(line));
      const waitsForRelease = params.input?.some(({ text }) =>
        text?.includes("Keep running until released"),
      );
      const quota = params.input?.some(({ text }) => text?.startsWith("fixture-quota"));
      if (waitsForRelease || !params.input?.some(({ text }) => text?.includes("Keep running")))
        setTimeout(async () => {
          if (waitsForRelease || quota) {
            const release = join(
              process.env.PE_TEST_CODEX_ROOT,
              quota ? "quota-fixture-release" : "send-fixture-release",
            );
            while (activeTurns.get(threadId)?.id === turn.id) {
              if (
                await access(release).then(
                  () => true,
                  () => false,
                )
              )
                break;
              await wait(100);
            }
          }
          if (activeTurns.get(threadId)?.id !== turn.id) return;
          if (
            quota ||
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
          const commands = params.input?.map(
            ({ text }) => text?.split("\n\nViewer at Send (", 1)[0],
          );
          const browserPrompt = commands?.find(
            (text) =>
              text?.startsWith("fixture-browser ") ||
              text === "I handed the browser back to you. Please continue.",
          );
          const hasCommand = (command) => commands?.includes(command);
          const afterInterrupt = hasCommand("fixture-pea-after-interrupt");
          let browserResult;
          if (browserPrompt)
            browserResult = await browserFixture(
              threadId,
              turn,
              browserPrompt.startsWith("fixture-browser ") ? browserPrompt.split(" ")[1] : "resume",
            ).catch((error) => `Browser fixture failed: ${error.message}`);
          if (params.input?.some(({ text }) => text?.startsWith("browser-policy-evidence")))
            browserResult = await browserPolicyFixture(threadId).catch(
              (error) => `Browser policy fixture failed: ${error.message}`,
            );
          const defaultText = delegationProbe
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
                        : write.startsWith("fixture-pe-do-unnamed ")
                          ? (thread, turn, args) => peDo(thread, turn, args, false)
                          : write.startsWith("fixture-native-write ")
                            ? nativeWrite
                            : writeWork
                    )(threadId, turn, JSON.parse(write.slice(write.indexOf(" ") + 1))).catch(
                      (error) => `Fixture MCP failed: ${error.message}`,
                    )
                  : params.input?.some(({ type, url }) => type === "image" && url === fixtureImage)
                    ? `PEA_FIXTURE_IMAGE shell=${process.env.PE_AGENT_SHELL}`
                    : afterInterrupt
                      ? await peFindAfterInterrupt(threadId, turn.id).catch(
                          (error) => `Fixture Pea call failed: ${error.message}`,
                        )
                      : hasCommand("route-cutover-open")
                        ? await openRoute(threadId, turn.id).catch(
                            (error) => `Fixture route command failed: ${error.message}`,
                          )
                        : params.input?.some(({ text }) => text === "Inspect the retained elements")
                          ? "Review 11001 and 11002. Example `11003`; [11004](https://example.invalid/element)."
                          : hasCommand("pid")
                            ? `PID=${process.pid}`
                            : hasCommand("link-kinds")
                              ? await linkKinds(threadId).catch(
                                  (error) => `Link fixture failed: ${error.message}`,
                                )
                              : hasCommand("route-cutover-pages")
                                ? "[See the readiness breakdown](/pages/chadds-duct-readiness/)\n\n[See the detail](/pages/chadds-duct-detail/?scope=all#airflow)\n\n[External reference](https://example.invalid/reference)"
                                : "PEA_FIXTURE";
          const text = browserResult ?? defaultText;
          if (activeTurns.get(threadId)?.id !== turn.id) return;
          // Tool rows as the engine names them (`server.tool`): Pea's own, the engine's, a stranger's.
          if (hasCommand("fixture-tool-rows"))
            for (const [server, tool] of [
              ["pea", "pe_find"],
              ["t3-code", "t3_thread_read"],
              ["t3-code", "html_render"],
              ["acme-tools", "sync_sheet_index"],
            ]) {
              const call = { id: randomUUID(), type: "mcpToolCall", server, tool, arguments: {} };
              notify(threadId, "item/started", {
                turnId: turn.id,
                item: { ...call, status: "inProgress" },
                startedAtMs: Date.now(),
              });
              notify(threadId, "item/completed", {
                turnId: turn.id,
                item: {
                  ...call,
                  status: "completed",
                  result: { content: [{ type: "text", text: "ok" }] },
                },
                completedAtMs: Date.now(),
              });
            }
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
          if (afterInterrupt) {
            const release = join(process.env.PE_TEST_CODEX_ROOT, "interrupt-fixture-release");
            while (activeTurns.get(threadId)?.id === turn.id) {
              if (
                await access(release).then(
                  () => true,
                  () => false,
                )
              )
                break;
              await wait(100);
            }
          }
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
