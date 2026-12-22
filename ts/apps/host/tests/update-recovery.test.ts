import { Effect, Stream } from "effect";
import { TestClock } from "effect/testing";
import { MachineOwner } from "../src/machine.ts";
import { effectTest } from "./effect-test.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { mkdtempSync, stateFixture } from "../../../tests/isolated-home/storage.ts";
import { createUpdateReader, type UpdateFact } from "../src/update-reader.ts";
import { updateAdmissionKind } from "../src/update-record.ts";
import { env, makePlan, writeProgress } from "./update-fixture.ts";

const fixture = () =>
  updateAdmissionKind.in(stateFixture(mkdtempSync(join(tmpdir(), "pe-update-rec-"))));
test("a lost acknowledgement recovers one detached handoff and a successor settles it once", async () => {
  const file = fixture();
  const planId = randomUUID();
  const handoffs: string[] = [];
  const launches: unknown[] = [];
  let id = "";
  const origin = createUpdateReader({
    file,
    sessionFilesRoot: dirname(file.path),
    installed: true,
    pid: 1111,
    boundPort: () => 45123,
    handoff: (request) => handoffs.push(request),
    run: async (args, detached) => {
      if (args.includes("check")) return env(makePlan(planId));
      if (args.includes("apply")) {
        const saved = JSON.parse(readFileSync(file.path, "utf8"));
        id = saved.requestId;
        launches.push({ saved, detached, args });
        writeProgress(dirname(file.path), id, planId, 1111, "running");
        throw Error("pipe lost before reply");
      }
      throw Error("Expected SDK evidence from disk");
    },
  });
  await origin.refresh(true);
  const applied = await origin.apply(planId, "automatic");
  expect(launches).toMatchObject([
    {
      saved: { planId, source: "automatic", port: 45123 },
      detached: true,
      args: expect.arrayContaining(["--no-shortcut-args"]),
    },
  ]);
  expect(applied.lifecycle).toMatchObject({ state: "handing-off", requestId: id });
  expect(handoffs).toEqual([id]);
  origin.stopping();
  expect(origin.current().lifecycle.state).toBe("host-stopping");
  const before = readFileSync(file.path, "utf8");
  const facts: UpdateFact[] = [];
  const successor = createUpdateReader({
    file,
    sessionFilesRoot: dirname(file.path),
    installed: true,
    pid: 2222,
    fact: (f) => facts.push(f),
    handoff: (request) => handoffs.push(request),
    run: async () => {
      throw Error("Expected SDK evidence from disk");
    },
  });
  expect(await successor.resumeHandoff()).toEqual({ port: 45123, requestId: id });
  expect(readFileSync(file.path, "utf8")).toBe(before);
  writeProgress(dirname(file.path), id, planId, 1111, "ok");
  const recovered = await successor.refresh(false);
  expect(recovered.lifecycle).toMatchObject({
    state: "result",
    requestId: id,
    outcome: { status: "ok" },
  });
  expect(recovered.showUpdateResult).toBe(true);
  await successor.respond(id, "shown");
  await successor.refresh(false);
  expect(handoffs).toEqual([id]);
  expect(facts).toMatchObject([
    {
      kind: "settled",
      requestId: id,
      state: "ok",
      automatic: true,
      fromVersion: "0.7.42",
      version: "0.7.43",
    },
  ]);
});

test("abandon pauses only this version and a late failure remains visible", async () => {
  const file = fixture();
  const planId = randomUUID();
  let time = Date.now();
  const now = () => new Date(time).toISOString();
  const gate = Promise.withResolvers<void>();
  const reader = createUpdateReader({
    file,
    sessionFilesRoot: dirname(file.path),
    installed: true,
    pid: 1111,
    now,
    run: async (args) => {
      if (args.includes("check")) return env(makePlan(planId, false, now()));
      if (args.includes("apply")) {
        await gate.promise;
        throw Error("lost");
      }
      return env(null, 2);
    },
  });
  await reader.refresh(true);
  const apply = reader.apply(planId, "web");
  const dropped = expect(apply).rejects.toThrow("abandoned");
  try {
    await expect.poll(() => reader.current().requestId).toBeTruthy();
    const id = reader.current().requestId!;
    await expect(reader.respond(id, "dismiss")).rejects.toThrow();
    time += 16 * 60_000;
    await reader.respond(id, "dismiss");
    await reader.respond(id, "abandon");
    await dropped;
    expect(reader.current().pausedVersion).toBe("0.7.43");
    writeProgress(dirname(file.path), id, planId, 1111, "failed");
    await reader.refresh(false);
    expect(reader.current().previousResults).toMatchObject([
      { abandoned: true, result: { requestId: id, outcome: { status: "failed" } } },
    ]);
  } finally {
    gate.resolve();
  }
});

effectTest("automatic handoff waits for two minutes without Revit and an idle Pea", () => {
  const file = fixture();
  let active = false;
  const update = createUpdateReader({
    file,
    sessionFilesRoot: dirname(file.path),
    installed: true,
    pid: 1111,
    run: async (args) => {
      if (args.includes("check")) return env(makePlan(randomUUID()));
      if (!args.includes("apply")) return env(null, 2);
      const { requestId, planId } = JSON.parse(readFileSync(file.path, "utf8"));
      writeProgress(dirname(file.path), requestId, planId, 1111, "running");
      return env(null);
    },
  });
  const empty = () => Effect.succeed([]);
  const machine = MachineOwner.layer(
    {
      update,
      events: Stream.never,
      sessions: empty,
      attachments: empty,
      peers: empty,
      years: empty,
      documents: () => Effect.die("No Revit"),
      holdings: () => Effect.die("No Revit"),
      host: () => Effect.fail(new Error("No service claim")),
    },
    { automaticUpdates: { peaActive: () => active } },
  );
  return Effect.gen(function* () {
    const owner = yield* MachineOwner;
    let observed = "";
    yield* owner.start(() => (value) => {
      observed = value.legs.sessions?.observedAtUtc ?? "";
    });
    const tick = (minutes: number) =>
      Effect.promise(async () => {
        await expect.poll(() => observed).toBe(new Date(minutes * 60000).toISOString());
      });
    yield* tick(0);
    yield* TestClock.adjust("1 minute");
    yield* tick(1);
    expect(update.current().requestId).toBeNull();
    active = true;
    yield* TestClock.adjust("1 minute");
    yield* tick(2);
    expect(update.current().requestId).toBeNull();
    active = false;
    yield* TestClock.adjust("1 minute");
    yield* Effect.promise(async () => {
      await expect.poll(() => update.current().lifecycle.state).toBe("handing-off");
    });
    expect(JSON.parse(readFileSync(file.path, "utf8"))).toMatchObject({ source: "automatic" });
  }).pipe(Effect.provide(machine));
});
