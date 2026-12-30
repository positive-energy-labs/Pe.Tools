import { runAction, runHost } from "./run-helpers.ts";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { reveal } from "@pe/host-contracts/credential-read";
import { HOST_CONTEXT_HEADER } from "@pe/host-contracts/contracts";
import { PostHog } from "posthog-node";
import { expect, onTestFinished, test } from "vite-plus/test";
import type { T3McpSession } from "../src/local/plugin-types.ts";
import { mintContext, retireContext } from "../src/page-identity.ts";
import { createReceiptExport, type ReceiptExporter } from "../src/receipt-export.ts";
import { bootHost, DOC_KEY, jsonReply, openMcpSession, rawHttp } from "./action-host.ts";
import { settle } from "./effect-test.ts";

const CLOSED_KEY = `${DOC_KEY.slice(0, -1)}${DOC_KEY.endsWith("0") ? "1" : "0"}`;
const PRIVATE = "Client Tower";
const script = {
  key: "op:scripting.execute",
  input: { scriptContent: `WriteLine("${PRIVATE}");` },
};
const stampFields = [
  "$geoip_disable",
  "$process_person_profile",
  "build",
  "commit",
  "component",
  "install_id",
  "lane",
  "process_session_id",
  "request_id",
  "version",
];

type Sent = { event: string; properties: Record<string, unknown> };

async function boot() {
  const sent: Sent[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    sent.push(...(JSON.parse(Buffer.concat(chunks).toString()).batch as Sent[]));
    res.end("{}");
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const address = receiver.address();
  if (!address || typeof address === "string") throw Error("Receiver did not start");
  const turn = randomUUID();
  const thread = randomUUID();
  let exporter: ReceiptExporter | undefined;
  const host = await bootHost({
    exchange: () => jsonReply({}),
    mcpSessions: new Map<string, T3McpSession>([
      [
        "pea-bearer",
        { thread, turn, stopRequested: false, ancestors: [], initiatingRole: "owner" },
      ],
    ]),
    receipts: (db) =>
      (exporter = createReceiptExport(
        db,
        {
          host: {
            installId: randomUUID(),
            processSessionId: randomUUID(),
            component: "host",
            lane: "dev",
            version: "dev",
            build: "dev",
            commit: "b".repeat(40),
          },
          web: null,
        },
        new PostHog("local-test", { host: `http://127.0.0.1:${address.port}` }),
        settle,
      )),
  });
  onTestFinished(async () => {
    await exporter?.close();
    await host.close();
    receiver.closeAllConnections();
    receiver.close();
  });
  const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
  let sentinels = 0;
  const events = async (name: string) => {
    const seen = () => sent.filter(({ event }) => event === "version_mismatch").length;
    await exporter!.record({ kind: "usage", event: "version_mismatch", counters: {} });
    sentinels++;
    await expect.poll(seen).toBe(sentinels);
    await new Promise((resolve) => setTimeout(resolve, 200));
    return sent.filter(({ event }) => event === name).map(({ properties }) => properties);
  };
  const post = async (path: string, body: unknown, context: string) => {
    const answer = await rawHttp(host.baseUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json", [HOST_CONTEXT_HEADER]: context },
      body: JSON.stringify(body),
    });
    return JSON.parse(answer.text) as Record<string, unknown>;
  };
  return { host, pea, post, events, sent, turn };
}

test("one refusal leaves one refusal_count with its code and caller, and the next move in the receipt", async () => {
  const { host, pea, post, events, sent, turn } = await boot();
  const before = (await events("refusal_count")).length;
  const refused = await runHost(pea, "operation.call", {
    body: { key: "scripting.execute", request: script.input },
  });
  expect(refused.parsed, refused.text).toMatchObject({
    status: "failed",
    refusals: [{ code: "operation.mutation", next: { kind: expect.any(String) } }],
  });
  const [first, ...rest] = (await events("refusal_count")).slice(before);
  expect(rest).toEqual([]);
  expect(first).toMatchObject({
    reason_code: "operation.mutation",
    origin_class: "pea",
    turn_id: turn,
    count: 1,
  });
  expect(Object.keys(first!).sort()).toEqual(
    [...stampFields, "count", "origin_class", "reason_code", "turn_id"].sort(),
  );
  const context = mintContext({ kind: "human", via: "local" });
  onTestFinished(() => retireContext(context));
  const human = reveal(context);
  await post("/call", { key: "scripting.execute", request: script.input }, human);
  await post("/actions", { id: randomUUID() }, human);
  await post("/call", { key: "scripting.execute", request: script.input }, "never-minted");
  expect(
    (await events("refusal_count"))
      .slice(before + 1)
      .map((row) => [row.reason_code, row.origin_class, row.turn_id])
      .sort(),
  ).toEqual([
    ["context.unknown", "system", undefined],
    ["operation.mutation", "human", undefined],
  ]);

  expect(JSON.stringify(sent)).not.toContain(PRIVATE);
  expect(JSON.stringify(sent)).not.toContain(CLOSED_KEY);
  const db = new DatabaseSync(host.dbPath, { readOnly: true });
  try {
    const { rows } = db
      .prepare(
        "SELECT count(*) AS rows FROM host_fact WHERE json_extract(payload_json, '$.body.event') = 'refusal_count'",
      )
      .get() as { rows: number };
    expect(rows).toBe(before + 3);
  } finally {
    db.close();
  }
});

test("a TypeScript-only action is a host_op", async () => {
  const { pea, events } = await boot();
  const said = await runAction(pea, "findings.say", {
    subject: "UniqueId:elem-42",
    kind: "claim",
    text: PRIVATE,
  });
  expect(await events("host_op"), said.text).toMatchObject([
    { op: "findings.say", ts_only: true, origin_class: "pea", outcome: "succeeded" },
  ]);
});

test("MCP analytics names runs and omits source, queries and private card names", async () => {
  const { pea, events, sent } = await boot();
  await pea.callTool("run", { source: "export default 'client-tower'" });
  await pea.callTool("find", { query: "client-tower" });
  await pea.callTool("find", { card: "skill:@client-tower/skills/duct" });
  const calls = await events("$mcp_tool_call");
  expect(calls.map((row) => `${row.$mcp_tool_name} ${row.capability_key}`).sort()).toEqual([
    "find undefined",
    "find undefined",
    "run run:ts",
  ]);
  expect(JSON.stringify(sent).toLowerCase()).not.toMatch(/client.tower/);
});
