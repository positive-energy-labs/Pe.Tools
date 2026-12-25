import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { defaultCapabilityIcon } from "@pe/host-contracts/agent";
import { expect, onTestFinished, test } from "vite-plus/test";
import { peRead } from "../src/pea/capability-tools.ts";
import { processToolHost, type McpToolContext } from "../src/shared/tool.ts";

function fakeCatalog() {
  const now = new Date().toISOString();
  const leg = { observedAtUtc: now, attemptedAtUtc: now, error: null };
  return {
    at: now,
    machine: {
      observedAtUtc: now,
      host: null,
      revit: { years: [], sessions: [], unclassifiedAttachments: [] },
      update: {
        plan: null,
        receipt: null,
        requestId: null,
        admittedPlanId: null,
        planLeg: leg,
        receiptLeg: leg,
        automatic: false,
        lifecycle: { state: "idle" },
        showUpdateResult: false,
      },
      legs: { sessions: leg, attachments: leg },
    },
    sources: {},
    diagnostics: [],
    capabilities: [
      {
        key: "route:reads.value",
        kind: "route-command",
        icon: defaultCapabilityIcon("route-command"),
        title: "reads.value",
        description: "Read a registered host value.",
        needs: "nothing",
        effect: "query",
        mutates: false,
        input: {
          anyOf: [
            {
              type: "object",
              properties: {
                read: { const: "fans.roster" },
                args: { type: "object", properties: { target: { type: "string" } } },
              },
            },
          ],
        },
        source: "catalog",
        rank: 2,
      },
    ],
  };
}

function toolContext(baseUrl: string): McpToolContext {
  return {
    agent: { toolCallId: "test-call" },
    mcp: { extra: { requestId: "req-1" } },
    host: processToolHost(baseUrl),
  };
}

async function startServer(
  onValue: (attempt: number) => { status: number; headers?: Record<string, string>; body: unknown },
) {
  let attempts = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/pe/capabilities") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(fakeCatalog()));
      return;
    }
    if (req.method === "POST" && url.pathname === "/pe/reads/value") {
      attempts += 1;
      const reply = onValue(attempts);
      res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
      res.end(JSON.stringify(reply.body));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, attempts: () => attempts };
}

test("pe_read route:reads.value retries transient 409 read.refresh-needed and succeeds", async () => {
  const server = await startServer((attempt) =>
    attempt <= 2
      ? {
          status: 409,
          headers: { "x-pe-refusal": "read.refresh-needed" },
          body: { error: { details: { problem: "read.refresh-needed" } } },
        }
      : { status: 200, body: { value: { rows: ["SF-1"] }, deps: [] } },
  );

  const answer = (await peRead.execute(
    {
      key: "route:reads.value",
      input: { read: "fans.roster", args: { target: "doc-1" } },
      timeoutSeconds: 30,
    },
    toolContext(server.baseUrl),
  )) as { ok: boolean; result: unknown };

  expect(server.attempts()).toBe(3);
  expect(answer.ok).toBe(true);
  expect(answer.result).toEqual({ value: { rows: ["SF-1"] }, deps: [] });
});

test("pe_read route:reads.value does not retry 409 without read.refresh-needed refusal header", async () => {
  const server = await startServer(() => ({
    status: 409,
    body: { error: { details: { problem: "native.failed" } } },
  }));

  const answer = (await peRead.execute(
    {
      key: "route:reads.value",
      input: { read: "fans.roster", args: { target: "doc-1" } },
      timeoutSeconds: 30,
    },
    toolContext(server.baseUrl),
  )) as { ok: boolean };

  expect(server.attempts()).toBe(1);
  expect(answer.ok).toBe(false);
});
