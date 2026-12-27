import { hostClient } from "@pe/mcps/host-client";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Row = {
  id: string;
  at: number;
  through: number | null;
  kind: string;
  title: string;
  data: Record<string, Json>;
};

export async function lastCopied(from: string) {
  const now = Date.now();
  const answer = (await (
    await hostClient()
  ).call("reads.value", {
    body: { read: "shell.activity", args: { fromMs: now - 1, toMs: now } },
  })) as { value: { coverage: { observed: { from: string; syncedMs: number }[] } } };
  return answer.value.coverage.observed.find((each) => each.from === from)?.syncedMs ?? null;
}

export async function observe(from: string, rows: Row[], fromMs?: number, nextWithinMs?: number) {
  const host = await hostClient();
  for (let start = 0; start === 0 || start < rows.length; start += 1000)
    await host.call("activity.observe", {
      body: {
        from,
        rows: rows.slice(start, start + 1000),
        ...(fromMs === undefined ? {} : { covered: { fromMs } }),
        ...(nextWithinMs === undefined ? {} : { nextWithinMs }),
      },
    });
}

export async function gatewayTool(name: string, args: Record<string, unknown>) {
  const { gateway } = (await (await hostClient()).call("aperture.get", {})) as {
    gateway: string | null;
  };
  if (!gateway) throw new Error("No gateway is set. Set one in Pea's settings.");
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
    if (answer.error) throw new Error(`${name}: ${String(answer.error.message).slice(0, 200)}`);
    return answer.result;
  };
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "pe-pod", version: "0" },
  });
  const result = await rpc("tools/call", { name, arguments: args });
  if (result?.isError) throw new Error(`${name}: ${String(result.content?.[0]?.text).slice(0, 200)}`);
  return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? "null");
}

export const emails = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [])
    .map((each) => String(typeof each === "string" ? each : (each?.email ?? "")).slice(0, 256))
    .filter(Boolean)
    .slice(0, 50);

export async function runPea(input: {
  prompt: string;
  title?: string;
  threadKey?: string;
  threadMode?: "new_thread" | "fresh_session" | "continue";
}) {
  const host = await hostClient();
  return (await host.call("pea.run", { body: input })) as { threadId: string; reused: boolean };
}

export function asked(days: number) {
  const input = JSON.parse(process.argv[2] ?? "{}") as { fromMs?: number; toMs?: number };
  const toMs = Number(input.toMs) > 0 ? Number(input.toMs) : Date.now();
  const given = Number(input.fromMs) > 0;
  return { fromMs: given ? Number(input.fromMs) : toMs - days * 86_400_000, toMs, given };
}
