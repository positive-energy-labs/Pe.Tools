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

test("one refusal leaves one refusal_count, with its code, its next door and who was refused", async () => {
  const { host, pea, post, events, sent, turn } = await boot();
  const before = (await events("refusal_count")).length;

  const refused = await pea.callTool("pe_do", { ...script, documentKey: CLOSED_KEY });
  expect(refused.parsed.refusal).toMatchObject({ code: "target.closed" });
  const [first, ...rest] = (await events("refusal_count")).slice(before);
  expect(rest).toEqual([]);
  expect(first).toMatchObject({
    reason_code: "target.closed",
    next: "op:instances.open",
    origin_class: "pea",
    turn_id: turn,
    count: 1,
  });
  expect(Object.keys(first!).sort()).toEqual(
    [...stampFields, "count", "next", "origin_class", "reason_code", "turn_id"].sort(),
  );

  const stranded = await pea.callTool("pe_do", { key: "revit:ID_VIEW_DEFAULT_3DVIEW" });
  expect(stranded.parsed.refusal).toMatchObject({ code: "revit.command.refused" });
  const [, second, ...more] = (await events("refusal_count")).slice(before);
  expect(more).toEqual([]);
  expect(second).toMatchObject({ reason_code: "revit.command.refused", origin_class: "pea" });
  expect(second).not.toHaveProperty("next");

  const context = mintContext({ kind: "human", via: "local" });
  onTestFinished(() => retireContext(context));
  const human = reveal(context);
  await post("/pe/do", { ...script, target: { kind: "document", key: CLOSED_KEY } }, human);
  await post("/call", { key: "scripting.execute", request: script.input }, human);
  await post("/actions", { id: randomUUID() }, human);
  await post("/call", { key: "scripting.execute", request: script.input }, "never-minted");
  expect(
    (await events("refusal_count"))
      .slice(before + 2)
      .map((row) => [row.reason_code, row.origin_class, row.turn_id])
      .sort(),
  ).toEqual([
    ["context.unknown", "system", undefined],
    ["operation.mutation", "human", undefined],
    ["target.closed", "human", undefined],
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
    expect(rows).toBe(before + 5);
  } finally {
    db.close();
  }
});

test("a TypeScript-only action is a host_op", async () => {
  const { pea, events } = await boot();
  const said = await pea.callTool("pe_do", {
    key: "op:findings.say",
    documentKey: DOC_KEY,
    input: { subject: "UniqueId:elem-42", kind: "claim", text: PRIVATE },
  });
  expect(await events("host_op"), said.text).toMatchObject([
    { op: "findings.say", ts_only: true, origin_class: "pea", outcome: "succeeded" },
  ]);
});

test("Pea's pe_do and pe_read name our capability keys, and only the kind of any other", async () => {
  const { pea, events, sent } = await boot();
  const called = [
    ["pe_do", "route:sizing.set", "route:sizing.set"],
    ["pe_read", "route:settings", "route:settings"],
    ["pe_read", "route:parameter-links", "route:parameter-links"],
    ["pe_read", "skill:@product/skills/make-page", "skill:@product/skills/make-page"],
    ["pe_read", "op:action.read", "op:action.read"],
    ["pe_do", "op:scripting.execute", "op:scripting.execute"],
    ["pe_do", "op:client-tower", "op:"],
    ["pe_read", "route:client-tower", "route:"],
    ["pe_read", "route:settings.client-tower", "route:"],
    ["pe_read", "skill:@client-tower/skills/duct", "skill:"],
    ["pe_read", "pod:client-tower", "pod:"],
    ["pe_do", "revit:ID_CLIENT_TOWER", "revit:"],
    ["pe_do", "client-tower", undefined],
    ["pe_do", "scripting.execute", undefined],
    ["pe_do", "command:work.start", undefined],
  ] as const;
  for (const [tool, key] of called) await pea.callTool(tool, { key });
  await pea.callTool("pe_find", { query: "client-tower", key: "route:settings" });
  const calls = await events("$mcp_tool_call");
  expect(calls.map((row) => `${row.$mcp_tool_name} ${row.capability_key}`).sort()).toEqual(
    [...called.map(([tool, , exported]) => `${tool} ${exported}`), "pe_find undefined"].sort(),
  );
  expect(JSON.stringify(sent).toLowerCase()).not.toMatch(/client.tower/);
});
