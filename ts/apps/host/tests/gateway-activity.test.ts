import { shellActivity } from "@pe/host-contracts/agent";
import { closeSharedPeDb, sharedPeDb } from "@pe/host-internal/sqlite";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { readGatewayActivity, syncGatewayActivity } from "../src/gateway-activity.ts";

const now = 1_798_083_000_000;
const row = shellActivity.data.shape.rows.element;
const iso = (ms: number) => new Date(ms).toISOString();

test("calendar events and recorded meetings are copied through an MCP gateway over HTTP", async ({
  onTestFinished,
}) => {
  let fireflies = true;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      const tool = params?.name;
      const result =
        method === "initialize"
          ? { protocolVersion: "2025-06-18" }
          : tool === "GoogleCalendar_list_events"
            ? {
                structuredContent: {
                  events: [
                    {
                      id: "e1",
                      summary: "Coordination",
                      start: { dateTime: iso(now - 7_200_000) },
                      end: { dateTime: iso(now - 3_600_000) },
                      attendees: [{ email: "a@firm.example" }, { email: "b@firm.example" }],
                    },
                    { id: "allday", summary: "Holiday", start: { date: "2026-12-24" }, end: {} },
                  ],
                },
              }
            : fireflies
              ? {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify([
                        {
                          id: "f1",
                          title: "Coordination",
                          dateString: iso(now - 7_000_000),
                          duration: 30.5,
                          participants: ["a@firm.example"],
                        },
                      ]),
                    },
                  ],
                }
              : { isError: true, content: [{ type: "text", text: "Too Many Requests" }] };
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const gateway = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const path = join(mkdtempSync(join(tmpdir(), "pe-gateway-")), "pe.db");
  const db = sharedPeDb(path);
  onTestFinished(() => {
    closeSharedPeDb(path);
    server.close();
  });
  const window = [now - 86_400_000, now] as const;
  expect(readGatewayActivity(db.db, ...window)).toEqual({
    coverage: { calendar: null, fireflies: null },
    rows: [],
  });
  await syncGatewayActivity(db, gateway, now);
  fireflies = false;
  await expect(syncGatewayActivity(db, gateway, now + 1000)).rejects.toThrow("Too Many Requests");
  const { coverage, rows } = readGatewayActivity(db.db, ...window);
  for (const each of rows) row.parse(each);
  expect(coverage.calendar?.syncedMs).toBe(now + 1000);
  expect(coverage.fireflies?.syncedMs).toBe(now);
  expect(rows.toSorted((a, b) => a.at - b.at)).toEqual([
    {
      source: "calendar",
      id: "e1",
      at: now - 7_200_000,
      through: now - 3_600_000,
      title: "Coordination",
      people: ["a@firm.example", "b@firm.example"],
    },
    {
      source: "fireflies",
      id: "f1",
      at: now - 7_000_000,
      through: now - 7_000_000 + 1_830_000,
      title: "Coordination",
      people: ["a@firm.example"],
    },
  ]);
});
