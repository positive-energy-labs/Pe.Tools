import type { CoreDb } from "@pe/host-core";
import { peDbSchema, type PeDb } from "@pe/host-internal/sqlite";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

const { kv } = peDbSchema;
const ns = "private_gateway";
const gatewayRows = eq(kv.ns, ns);
const stamp = z.int().positive().max(8_640_000_000_000_000);
const people = z.array(z.string().min(1).max(256)).max(50);
const entry = z.strictObject({
  at: stamp,
  through: stamp,
  title: z.string().max(256),
  people,
});
type Entry = z.infer<typeof entry> & { id: string };
const synced = z.strictObject({ at: stamp, fromMs: stamp });
const sources = ["calendar", "fireflies"] as const;
type Source = (typeof sources)[number];

const text = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : "";
const emails = (value: unknown) =>
  (Array.isArray(value) ? value : [])
    .flatMap((each) => (typeof each === "string" ? [each] : text(each?.email, 256) || []))
    .filter(Boolean)
    .slice(0, 50);

async function callTool(gateway: string, name: string, args: Record<string, unknown>) {
  let session: string | null = null;
  const rpc = async (method: string, params: unknown) => {
    const response = await fetch(`${gateway}/v1/mcp`, {
      method: "POST",
      signal: AbortSignal.timeout(60_000),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!response.ok) throw new Error(`${name}: gateway answered ${response.status}`);
    session ??= response.headers.get("mcp-session-id");
    const body = await response.text();
    const data = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .at(-1);
    const answer = JSON.parse(data ? data.slice(5) : body);
    if (answer.error) throw new Error(`${name}: ${text(answer.error.message, 200)}`);
    return answer.result;
  };
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pe-host", version: "0" },
  });
  const result = await rpc("tools/call", { name, arguments: args });
  if (result?.isError) throw new Error(`${name}: ${text(result.content?.[0]?.text, 200)}`);
  return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? "null");
}

const local = (ms: number) => {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const readers: Record<Source, (gateway: string, fromMs: number, toMs: number) => Promise<Entry[]>> =
  {
    calendar: async (gateway, fromMs, toMs) => {
      const answer = await callTool(gateway, "GoogleCalendar_list_events", {
        startTime: local(fromMs),
        endTime: local(toMs),
      });
      return (Array.isArray(answer?.events) ? answer.events : []).flatMap((event: any) => {
        const at = Date.parse(event?.start?.dateTime);
        const through = Date.parse(event?.end?.dateTime);
        if (!(at > 0) || !(through >= at) || typeof event.id !== "string") return [];
        return [
          {
            id: event.id,
            at,
            through,
            title: text(event.summary, 256),
            people: emails(event.attendees),
          },
        ];
      });
    },
    fireflies: async (gateway, fromMs) => {
      const answer = await callTool(gateway, "fireflies_fireflies_get_transcripts", {
        format: "json",
        fromDate: new Date(fromMs).toISOString().slice(0, 10),
        limit: 50,
      });
      return (Array.isArray(answer) ? answer : []).flatMap((meeting: any) => {
        const at = Date.parse(meeting?.dateString);
        const minutes = Number(meeting?.duration);
        if (!(at > 0) || typeof meeting.id !== "string") return [];
        return [
          {
            id: meeting.id,
            at,
            through: at + Math.round((minutes > 0 ? minutes : 0) * 60_000),
            title: text(meeting.title, 256),
            people: emails(meeting.participants),
          },
        ];
      });
    },
  };

const backfillMs = 14 * 86_400_000;

export async function syncGatewayActivity(db: PeDb, gateway: string, now: number) {
  const fromMs = now - backfillMs;
  const failures: string[] = [];
  for (const source of sources) {
    try {
      const entries = z
        .array(entry.extend({ id: z.string().min(1).max(256) }))
        .parse(await readers[source](gateway, fromMs, now + 86_400_000));
      db.transaction(`gateway.${source}`, (tx) => {
        const put = (key: string, row: unknown) => {
          const value = JSON.stringify(row);
          tx.insert(kv)
            .values({ ns, key, value })
            .onConflictDoUpdate({ target: [kv.ns, kv.key], set: { value } })
            .run();
        };
        for (const { id, ...row } of entries) put(`${source}:${id}`, row);
        const earlier = readSynced(tx, source);
        put(`synced:${source}`, { at: now, fromMs: Math.min(fromMs, earlier?.fromMs ?? fromMs) });
      });
    } catch (error) {
      failures.push(String(error).slice(0, 300));
    }
  }
  if (failures.length) throw new Error(failures.join("; "));
}

function readSynced(db: CoreDb, source: Source) {
  const row = db
    .select({ value: kv.value })
    .from(kv)
    .where(and(gatewayRows, eq(kv.key, `synced:${source}`)))
    .get();
  try {
    return row && synced.parse(JSON.parse(row.value));
  } catch {
    return;
  }
}

export function readGatewayActivity(db: CoreDb, fromMs: number, toMs: number) {
  const coverage = Object.fromEntries(
    sources.map((source) => {
      const last = readSynced(db, source);
      return [source, last ? { syncedMs: last.at, fromMs: last.fromMs } : null];
    }),
  ) as Record<Source, { syncedMs: number; fromMs: number } | null>;
  const rows = db
    .select({ key: kv.key, value: kv.value })
    .from(kv)
    .where(
      and(
        gatewayRows,
        sql`${kv.key} not like 'synced:%' and json_valid(${kv.value}) and
        json_extract(${kv.value}, '$.at') < ${toMs} and json_extract(${kv.value}, '$.through') >= ${fromMs}`,
      ),
    )
    .all()
    .flatMap(({ key, value }) => {
      const source = sources.find((each) => key.startsWith(`${each}:`));
      try {
        if (!source) return [];
        return [{ source, id: key.slice(source.length + 1), ...entry.parse(JSON.parse(value)) }];
      } catch {
        return [];
      }
    });
  return { coverage, rows };
}
