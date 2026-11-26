import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const send = (message) => console.log(JSON.stringify(message));
const cwd = process.cwd();
const activeTurns = new Map();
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
      reply(response(randomUUID()));
      break;
    case "thread/resume":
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
      if (!params.input?.some(({ text }) => text?.includes("Keep running")))
        setTimeout(() => {
          if (activeTurns.get(threadId)?.id !== turn.id) return;
          const text = params.input?.some(
            ({ type, url }) => type === "image" && url === fixtureImage,
          )
            ? "PEA_FIXTURE_IMAGE"
            : params.input?.some(({ text }) => text === "Inspect the retained elements")
              ? "Review 11001 and 11002. Example `11003`; [11004](https://example.invalid/element)."
              : params.input?.some(({ text }) => text === "pid")
                ? `PID=${process.pid}`
                : params.input?.some(({ text }) => text === "route-cutover-pages")
                  ? "[See the readiness breakdown](/pages/chadds-duct-readiness/)\n\n[See the detail](/pages/chadds-duct-detail/?scope=all#airflow)\n\n[External reference](https://example.invalid/reference)"
                  : "PEA_FIXTURE";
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
