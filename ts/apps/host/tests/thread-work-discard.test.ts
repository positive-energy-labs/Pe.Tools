import { documentKeySchema } from "@pe/host-contracts/agent";
import { workStoreFixture } from "./storage.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { stateMachine } from "../../../tests/isolated-home/storage.ts";
import { dirname } from "node:path";
import { mkdtempWork as mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey } from "@pe/host-contracts/agent";
import { createPeRoutes } from "../src/pe-routes.ts";

test("the thread-work Reading skips an undecodable record silently and keeps it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-thread-work-discard-"));
  const key = bindWork("thread-work-discard", documentKeySchema.parse("test"));
  const spec = {
    route: key.route,
    scopeKind: "document" as const,
    title: "Work",
    description: "Authored Work",
    schemaVersion: 2,
    schema: z.object({ note: z.string().default("") }),
  };
  const unread = (frame: unknown) =>
    ((frame as { value?: { observations?: string[] } }).value?.observations ?? []).filter((line) =>
      line.includes("could not be inspected"),
    );
  const priorRoot = hostOwnership.rootPath;
  Object.defineProperty(hostOwnership, "rootPath", {
    value: dirname(stateMachine(dir).state),
    configurable: true,
  });
  let release: (() => void) | undefined;
  try {
    // A row its route's decoder rejects reads as absent and stays as stored (the owner's ruling).
    const store = workStoreFixture(dir);
    const rejected = { version: 1, schemaVersion: 2, revision: 1, doc: { note: 5 } };
    await store.setState({ targetKey: workKey(key), route: key.route, value: rejected });
    const app = createPeRoutes({
      store,
      registrations: [{ spec }],
    });
    const frames: unknown[] = [];
    release =
      app.observe(
        { kind: "thread-work" } as never,
        (frame: unknown) => frames.push(frame),
        null as never,
      ) ?? undefined;
    await expect.poll(() => frames.length, { timeout: 5_000 }).toBeGreaterThan(0);
    expect(unread(frames.at(-1))).toEqual([]);
    expect(
      (await app.fetch(new Request(`http://host/pe/route-state/${key.route}?target=test`))).status,
    ).toBe(200);
    expect(await store.getState({ targetKey: workKey(key), route: key.route })).toEqual(rejected);
    await expect.poll(() => unread(frames.at(-1)), { timeout: 10_000, interval: 250 }).toEqual([]);
  } finally {
    release?.();
    Object.defineProperty(hostOwnership, "rootPath", { value: priorRoot, configurable: true });
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
