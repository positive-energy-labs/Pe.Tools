import { startHostInstance, type HostInstance } from "@pe/host/scripts/host-instance.ts";
import { copyFileSync, globSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, onTestFinished, test } from "vite-plus/test";
import { claimedHost } from "../src/claimed-host.ts";
import { rideRestarts } from "../src/host-gap.ts";
import { proofHost } from "../src/host.ts";

async function heldHost(limitMs: number, late = false) {
  const root = mkdtempSync(join(tmpdir(), "pe-restart-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const start = async () => {
    const instance = await startHostInstance({ root, web: "source" });
    onTestFinished(instance.stop);
    return instance;
  };
  const first = await start();
  const signal = AbortSignal.timeout(200_000);
  const [claim] = globSync(join(first.paths.state, "services/host*.json"));
  const seen = join(mkdtempSync(join(root, "seen-")), basename(claim!));
  const showClaim = () => copyFileSync(claim!, seen);
  showClaim();
  const link = await claimedHost(late ? seen : claim!, signal);
  const host = proofHost(link.instance, signal);
  const held = () => ({ host: link.id(), revit: "same", document: "same" });
  let gaps: object[] = [];
  let tries = 0;
  const look = rideRestarts(
    {
      was: held(),
      hostId: link.claimed,
      async back(signal) {
        tries++;
        await link.renew(signal);
        return held();
      },
    },
    async () => {
      const answer = await host.fetch("/runs");
      expect(answer.status).toBe(200);
      return (await answer.json()) as object[];
    },
    (all) => (gaps = all),
    signal,
    limitMs,
  );
  let looks = 0;
  let ended: unknown;
  const over = new AbortController();
  const loop = (async () => {
    while (!over.signal.aborted) {
      await look();
      looks++;
      await delay(200);
    }
  })().catch((error: unknown) => (ended = error));
  onTestFinished(() => over.abort());
  const kill = (instance: HostInstance) => process.kill(instance.pid, "SIGKILL");
  await expect.poll(() => looks, { timeout: 10_000 }).toBeGreaterThan(1);
  return {
    first,
    start,
    kill,
    loop,
    showClaim,
    looks: () => looks,
    tries: () => tries,
    gaps: () => gaps,
    ended: () => ended,
  };
}

test("a hold loop carries on when its real Host is killed and started again", async () => {
  const held = await heldHost(60_000);
  held.kill(held.first);
  await delay(4_000);
  const before = held.looks();
  expect(held.ended()).toBeUndefined();
  const next = await held.start();
  expect(next.url).toBe(held.first.url);
  await expect.poll(held.looks, { timeout: 30_000 }).toBeGreaterThan(before + 2);
  expect(held.ended()).toBeUndefined();
  expect(held.gaps()).toEqual([
    expect.objectContaining({
      from: held.first.instanceId,
      to: next.instanceId,
      ended: "Back to the same Revit",
    }),
  ]);
});

test("a new Host that answers before its claim is written is not back yet", async () => {
  const held = await heldHost(60_000, true);
  held.kill(held.first);
  const next = await held.start();
  const before = held.looks();
  const tried = held.tries();
  await expect
    .poll(() => held.tries() - tried + held.looks() - before, { timeout: 30_000 })
    .toBeGreaterThan(3);
  expect(held.gaps()).toEqual([]);
  held.showClaim();
  await expect.poll(held.looks, { timeout: 30_000 }).toBeGreaterThan(before + 2);
  expect(held.ended()).toBeUndefined();
  expect(held.gaps()).toEqual([
    expect.objectContaining({ from: held.first.instanceId, to: next.instanceId }),
  ]);
});

test("a hold loop ends when its real Host is killed and never returns", async () => {
  const held = await heldHost(5_000);
  held.kill(held.first);
  await held.loop;
  expect(String(held.ended())).toContain("No Host in 5 s");
  expect(held.gaps()).toMatchObject([{ from: held.first.instanceId, to: null }]);
});
