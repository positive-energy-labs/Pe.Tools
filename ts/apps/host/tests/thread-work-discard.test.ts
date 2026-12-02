import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { stateMachine } from "../../../tests/isolated-home/storage.ts";
import { dirname } from "node:path";
import { mkdtempWork as mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey } from "@pe/agent-contracts";
import { createPeRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";

test("the thread-work Reading skips an unreadable record silently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-thread-work-discard-"));
  const key = bindWork("thread-work-discard", null);
  const name =
    createHash("sha256")
      .update(`${key.route}:${workKey(key)}`)
      .digest("hex") + ".json";
  const spec = {
    route: key.route,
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
    await writeFile(
      join(dir, name),
      '{"format":"route-state-record-v2","targetKey":"x","value":{"trunc',
    );
    const app = createPeRoutes({
      store: fileRouteDocumentStore(stateFixture(dir)),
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
    expect((await app.fetch(new Request(`http://host/pe/route-state/${key.route}`))).status).toBe(
      200,
    );
    expect(await readdir(dir)).toEqual([name]);
    await expect.poll(() => unread(frames.at(-1)), { timeout: 10_000, interval: 250 }).toEqual([]);
  } finally {
    release?.();
    Object.defineProperty(hostOwnership, "rootPath", { value: priorRoot, configurable: true });
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
