import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { expect, onTestFinished, test } from "vite-plus/test";
import { rideRestarts } from "../src/host-gap.ts";
import { proofHost } from "../src/host.ts";

async function serve(held: object, port = 0) {
  const server = createServer((_, reply) => reply.end(JSON.stringify(held)));
  await new Promise<void>((ready) => server.listen(port, "127.0.0.1", ready));
  const stop = () => {
    server.closeAllConnections();
    return new Promise<void>((closed) => server.close(() => closed()));
  };
  onTestFinished(stop);
  return { port: (server.address() as AddressInfo).port, stop };
}

const was = { host: "host-1", revit: "42 started 1", document: "model open 7" };

async function hold(limitMs: number) {
  const first = await serve(was);
  let id = was.host;
  let gaps: object[] = [];
  const get = async (signal?: AbortSignal) =>
    (await fetch(`http://127.0.0.1:${first.port}`, { signal: signal ?? null })).json();
  const { pid } = spawnSync(process.execPath, ["--version"]);
  const url = `http://127.0.0.1:${first.port}`;
  const host = proofHost({ url, pid, fetch }, AbortSignal.timeout(20_000));
  const look = rideRestarts(
    { was, hostId: () => id, back: get },
    async () => (await host.fetch(url)).json(),
    (all) => (gaps = all),
    AbortSignal.timeout(20_000),
    limitMs,
  );
  expect(await look()).toEqual(was);
  return {
    look,
    gaps: () => gaps,
    async restart(next: typeof was | null, afterMs: number) {
      await first.stop();
      const looking = look().catch((error: Error) => error);
      await delay(afterMs);
      if (next) await serve(next, first.port);
      if (next) id = next.host;
      return looking;
    },
  };
}

test("a hold rides out a Host restart and records it", async () => {
  const held = await hold(10_000);
  const next = { ...was, host: "host-2" };
  expect(await held.restart(next, 1_200)).toEqual(next);
  expect(await held.look()).toEqual(next);
  expect(held.gaps()).toEqual([
    expect.objectContaining({ from: "host-1", to: "host-2", ended: "Back to the same Revit" }),
  ]);
  expect((held.gaps()[0] as { seconds: number }).seconds).toBeGreaterThan(1.1);
});

test("a hold records a Host replaced between two looks", async () => {
  const first = await serve({ ...was, host: "host-2" });
  const get = async () => (await fetch(`http://127.0.0.1:${first.port}`)).json();
  let gaps: object[] = [];
  const signal = AbortSignal.timeout(5_000);
  await rideRestarts(
    { was, hostId: () => "host-2", back: get },
    get,
    (all) => (gaps = all),
    signal,
  )();
  expect(gaps).toMatchObject([{ from: "host-1", to: "host-2" }]);
});

test("a hold ends when the Host never returns", async () => {
  const held = await hold(1_500);
  expect(String(await held.restart(null, 0))).toMatch(/No Host in 1.5 s\. Last: .*fetch failed/);
  expect(held.gaps()).toMatchObject([{ from: "host-1", to: null }]);
});

test.each([{ revit: "43 started 2" }, { document: "no longer open" }])(
  "a hold ends when the Host comes back to %o",
  async (other) => {
    const held = await hold(10_000);
    const said = String(await held.restart({ ...was, host: "host-2", ...other }, 300));
    expect(said).toContain(Object.values(other)[0]);
    expect(held.gaps()).toMatchObject([{ from: "host-1", to: "host-2" }]);
  },
);
