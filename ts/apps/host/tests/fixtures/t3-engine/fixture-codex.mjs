import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const send = (message) => console.log(JSON.stringify(message));
const cwd = process.cwd();
const threadId = randomUUID();
let activeTurn;
let count = 0;
const notify = (method, body) => send({ method, params: { threadId, ...body } });
const thread = {
  id: threadId,
  sessionId: threadId,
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
};
const response = {
  thread,
  model: "gpt-5.4",
  modelProvider: "openai",
  serviceTier: null,
  cwd,
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandbox: { type: "dangerFullAccess" },
  reasoningEffort: null,
};
const finish = (status) => {
  if (!activeTurn) return;
  const turn = { ...activeTurn, status };
  activeTurn = undefined;
  notify("turn/completed", { turn });
};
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
      reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false });
      break;
    case "model/list":
    case "skills/list":
      reply({ data: [], nextCursor: null });
      break;
    case "thread/start":
    case "thread/resume":
      reply(response);
      break;
    case "turn/start": {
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
      activeTurn = turn;
      reply({ turn });
      notify("turn/started", { turn });
      count++;
      if (count === 1)
        setTimeout(() => {
          const itemId = randomUUID();
          const item = { id: itemId, type: "agentMessage", text: "", phase: null };
          notify("item/started", { turnId: turn.id, item });
          notify("item/agentMessage/delta", { turnId: turn.id, itemId, delta: "PEA_FIXTURE" });
          notify("item/completed", { turnId: turn.id, item: { ...item, text: "PEA_FIXTURE" } });
          finish("completed");
        }, 2_000);
      break;
    }
    case "turn/interrupt":
      reply({});
      if (params.turnId === activeTurn?.id) finish("interrupted");
      break;
    default:
      reply({});
  }
}
