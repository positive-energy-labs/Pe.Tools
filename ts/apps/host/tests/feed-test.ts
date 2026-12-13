import { expect } from "vite-plus/test";

/** Read one SSE event matching `predicate` from `/feed` with an explicit timeout. */
export async function readFeedUntil(
  url: string,
  headers: Record<string, string>,
  predicate: (event: Record<string, unknown>) => boolean,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const seen: unknown[] = [];
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`SSE stream closed; seen=${JSON.stringify(seen)}`);
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const dataLine = block
          .split("\n")
          .find((line) => line.startsWith("data:"))
          ?.slice(5)
          .trim();
        if (!dataLine) continue;
        const parsed = JSON.parse(dataLine) as Record<string, unknown>;
        seen.push(parsed);
        if (predicate(parsed)) return parsed;
      }
    }
  } catch (err) {
    throw new Error(
      `readFeedUntil failed (${err instanceof Error ? err.message : String(err)}); seen=${JSON.stringify(seen)}`,
    );
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
