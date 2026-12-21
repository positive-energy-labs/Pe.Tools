import { createServer } from "node:http";
import { expect, test } from "vite-plus/test";
import { Diagnostics, type DiagnosticsState, type Post } from "./diagnostics";

type WireBatch = {
  browserSessionId: string;
  dropped: number;
  facts: Array<{ at: string; body: Record<string, unknown> }>;
};

async function startCollector(
  handler: (
    batch: WireBatch,
    attempt: number,
  ) =>
    | Promise<{ status: number; body?: unknown; drop?: boolean }>
    | { status: number; body?: unknown; drop?: boolean },
) {
  const received: WireBatch[] = [];
  let attempt = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const batch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as WireBatch;
    received.push(batch);
    const decision = await handler(batch, ++attempt);
    if (decision.drop) {
      res.destroy();
      return;
    }
    res
      .writeHead(decision.status, { "content-type": "application/json" })
      .end(JSON.stringify(decision.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Collector did not bind");
  const url = `http://127.0.0.1:${addr.port}/pe/diagnostics`;
  const post: Post = (body) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { received, post, close };
}

test("local messages never cross the wire, recent keeps 8 non-navigation faults, and 64-cap drops report deltas", async ({
  onTestFinished,
}) => {
  const secretMessage = "local-only stack detail C:/Private/secret.rvt";
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let sawFirst!: () => void;
  const firstArrived = new Promise<void>((resolve) => {
    sawFirst = resolve;
  });

  const collector = await startCollector(async (_batch, attempt) => {
    if (attempt === 1) {
      sawFirst();
      await firstHeld;
    }
    return { status: 200, body: { accepted: true } };
  });
  onTestFinished(collector.close);

  let clock = 1_800_000_000_000;
  const owner = new Diagnostics(collector.post, () => (clock += 10));
  const seenStates: DiagnosticsState[] = [];
  const unsubscribe = owner.subscribe(() => seenStates.push(owner.getState()));

  // Overflow 64 pending: 67 total -> 3 dropped, and 1 navigation excluded from recent.
  for (let i = 0; i < 66; i++) {
    owner.report({ code: "reading.timeout", elapsedMs: i }, new Error(`${secretMessage} #${i}`));
  }
  owner.report(
    {
      code: "navigation",
      navigation: {
        source: "link",
        destination: "fans",
        history: "push",
        place: null,
        refusal: null,
      },
    },
    new Error("nav-only local error"),
  );

  // Recent keeps only the 8 newest non-navigation faults with local messages intact.
  expect(owner.getState().recent).toHaveLength(8);
  expect(owner.getState().recent.every((r) => r.body.code === "reading.timeout")).toBe(true);
  expect(owner.getState().recent[0]?.message).toBe(`${secretMessage} #65`);
  expect(owner.getState().dropped).toBe(3);

  // Wait for first batch to reach the loopback server, then enqueue a burst while it is in flight.
  // Because `pending` is already at the 64-item cap while in flight, pushing one more shifts out
  // the oldest buffered entry and increments the drop delta by 1 for the follow-up batch.
  await firstArrived;
  expect(owner.getState().delivery).toBe("sending");
  owner.report({ code: "stream.failed", streamKind: "machine" }, new Error("in-flight burst"));

  // Release first batch; the in-flight burst flushes automatically in a second batch.
  releaseFirst();
  await expect.poll(() => collector.received.length, { timeout: 5_000 }).toBe(2);
  await expect.poll(() => owner.getState().delivery, { timeout: 5_000 }).toBe("delivered");

  expect(collector.received[0]?.facts).toHaveLength(64);
  expect(collector.received[0]?.dropped).toBe(3);
  expect(collector.received[0]?.facts.at(-1)?.body).toEqual({
    kind: "diagnostic",
    code: "navigation",
    navigation: {
      source: "link",
      destination: "fans",
      history: "push",
      place: null,
      refusal: null,
    },
  });
  expect(collector.received[1]?.facts).toHaveLength(1);
  expect(collector.received[1]?.facts[0]?.body).toEqual({
    kind: "diagnostic",
    code: "stream.failed",
    streamKind: "machine",
  });
  expect(collector.received[1]?.dropped).toBe(1);
  expect(owner.getState().pending).toBe(0);

  // Follow-up batch below cap reports dropped=0 (no double counting of previous drops).
  owner.report({ code: "host.failed", routeCode: "call" }, new Error("post-burst"));
  await expect.poll(() => collector.received.length, { timeout: 5_000 }).toBe(3);
  expect(collector.received[2]?.dropped).toBe(0);
  expect(seenStates.length).toBeGreaterThan(2);

  // Zero local messages cross the wire.
  expect(JSON.stringify(collector.received)).not.toContain(secretMessage);
  expect(JSON.stringify(collector.received)).not.toContain("in-flight burst");
  expect(JSON.stringify(collector.received)).not.toContain("nav-only local error");
  unsubscribe();
});

test("404 stays silent, 4xx refuses without resend, and network outage emits host.unreachable on recovery", async ({
  onTestFinished,
}) => {
  let mode: "404" | "400" | "drop" | "ok" = "400";
  const collector = await startCollector(() => {
    if (mode === "404") return { status: 404 };
    if (mode === "400") return { status: 400, body: { error: { message: "bad batch" } } };
    if (mode === "drop") return { status: 200, drop: true };
    return { status: 200, body: { accepted: true } };
  });
  onTestFinished(collector.close);

  let clock = 1_800_000_000_000;
  const owner = new Diagnostics(collector.post, () => clock);

  // 1. 4xx refused: discarded, counted, never resent.
  owner.report({ code: "pane.failed" }, "boom");
  await expect.poll(() => owner.getState().delivery).toBe("refused");
  expect(owner.getState()).toMatchObject({
    delivery: "refused",
    detail: "bad batch",
    pending: 0,
    refused: 1,
  });

  // 2. 404 silent: kept pending.
  mode = "404";
  owner.report({ code: "parts.failed" });
  await expect.poll(() => owner.getState().delivery).toBe("silent");
  expect(owner.getState().pending).toBe(1);
  expect(owner.getState().detail).toContain("no diagnostic intake");

  // 3. Network failure sets downSince, then recovery emits host.unreachable with elapsedMs.
  mode = "drop";
  const recovering = new Diagnostics(collector.post, () => clock);
  recovering.report({ code: "reading.failed", readingKind: "machine" });
  await expect.poll(() => recovering.getState().delivery).toBe("unreachable");
  expect(recovering.getState().pending).toBe(1);

  // Advance clock by 4.5s and restore server; retry fires after 2s backoff and emits recovery fact.
  clock += 4_500;
  mode = "ok";
  const beforeCount = collector.received.length;
  await expect
    .poll(
      () =>
        collector.received
          .slice(beforeCount)
          .flatMap((b) => b.facts)
          .some((f) => f.body.code === "host.unreachable"),
      { timeout: 6_000 },
    )
    .toBe(true);
  await expect.poll(() => recovering.getState().delivery, { timeout: 5_000 }).toBe("delivered");
  const recoveryFact = collector.received
    .slice(beforeCount)
    .flatMap((b) => b.facts)
    .find((f) => f.body.code === "host.unreachable");
  expect(recoveryFact?.body).toEqual({
    kind: "diagnostic",
    code: "host.unreachable",
    elapsedMs: 4_500,
  });
});
