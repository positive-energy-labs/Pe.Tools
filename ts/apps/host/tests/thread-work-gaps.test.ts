import { stateFixture, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { mkdtempWork as mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey } from "@pe/agent-contracts";
import { createPeRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { openThreadWork } from "../src/thread-work-context.ts";

// Review 2026-12-01: a chat's Work gaps reach its row through the production readers: the Work
// census (a record that does not decode) joined to the saved links file, and that file unreadable.
const TORN = '{"format":"route-state-record-v2","targetKey":"x","value":{"trunc';
async function gapsFor(links: string, record = TORN) {
  const dir = await mkdtemp(join(tmpdir(), "pe-thread-work-gaps-"));
  const key = bindWork("thread-work-gaps", null);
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
  const priorRoot = hostOwnership.rootPath;
  Object.defineProperty(hostOwnership, "rootPath", {
    value: dirname(stateMachine(dir).state),
    configurable: true,
  });
  const work = join(dir, "work");
  const saved = join(dir, "links");
  await mkdir(work);
  await mkdir(saved);
  let release: (() => void) | undefined;
  try {
    await writeFile(join(work, name), record);
    await writeFile(join(saved, "thread-work.json"), links.replace("$KEY", JSON.stringify(key)));
    const threadWork = openThreadWork(stateFixture(saved), () => []);
    const app = createPeRoutes({
      store: fileRouteDocumentStore(stateFixture(work)),
      registrations: [{ spec }],
      navigation: {
        contexts: () => [{ threadId: "chat-1", context: threadWork.context("chat-1") }],
        documents: async () => [],
      },
    });
    const frames: unknown[] = [];
    release =
      app.observe(
        { kind: "thread-work" } as never,
        (frame: unknown) => frames.push(frame),
        null as never,
      ) ?? undefined;
    await expect.poll(() => frames.length, { timeout: 5_000 }).toBeGreaterThan(0);
    const value = (frames.at(-1) as { value?: { threads?: { gaps?: unknown }[] } }).value;
    return value?.threads?.[0]?.gaps;
  } finally {
    release?.();
    Object.defineProperty(hostOwnership, "rootPath", { value: priorRoot, configurable: true });
    await rm(dir, { recursive: true, force: true });
  }
}

test("a chat whose linked Work did not decode says so; one whose links are unreadable says that", async () => {
  expect(
    await gapsFor('{"chat-1":{"documents":[],"works":[{"key":$KEY,"documentId":null}]}}'),
  ).toEqual({ links: false, unreadable: 1 });
  expect(await gapsFor('{"chat-1":{"documents":[], "works": [tor')).toEqual({
    links: true,
    unreadable: 0,
  });
  // Valid JSON in an older shape at the linked name is unreadable, the same as a torn record.
  expect(
    await gapsFor(
      '{"chat-1":{"documents":[],"works":[{"key":$KEY,"documentId":null}]}}',
      '{"targetKey":"x","value":{"note":"old"}}',
    ),
  ).toEqual({ links: false, unreadable: 1 });
  // No links is not a gap.
  expect(await gapsFor("{}")).toBeUndefined();
}, 60_000);
