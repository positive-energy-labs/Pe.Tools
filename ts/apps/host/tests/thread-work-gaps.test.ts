import { stateFixture, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { mkdtempWork as mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey } from "@pe/agent-contracts";
import { createPeRoutes } from "../src/pe-routes.ts";
import { fileRouteDocumentStore } from "../src/route-document-store.ts";
import { openThreadWork } from "../src/thread-work-context.ts";

// Review 2026-12-01: a chat's Work gaps reach its row through the production readers: the Work
// census joined to the saved links file. Per the owner's ruling, a file that does not decode is
// absent (no gap); one that cannot be read at all is a gap. `UNREADABLE` puts a folder at the name,
// so the read itself fails.
const TORN = '{"format":"route-state-record-v2","targetKey":"x","value":{"trunc';
const UNREADABLE = Symbol("unreadable");
/** A links file one byte over the 16 MiB bound that Work records also have. */
const OVERSIZE = Symbol("oversize");
const LINKED = '{"chat-1":{"documents":[],"works":[{"key":$KEY,"documentId":null}]}}';
async function gapsFor(
  links: string | typeof UNREADABLE | typeof OVERSIZE,
  record: string | typeof UNREADABLE = TORN,
) {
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
    if (record === UNREADABLE) await mkdir(join(work, name));
    else await writeFile(join(work, name), record);
    if (links === UNREADABLE) await mkdir(join(saved, "thread-work.json"));
    else if (links === OVERSIZE) {
      await writeFile(join(saved, "thread-work.json"), "{}");
      await truncate(join(saved, "thread-work.json"), 16 * 1024 * 1024 + 1);
    } else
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

test("a chat says when its linked Work or its links cannot be read; undecodable bytes are absent", async () => {
  // A linked record that cannot be read at all, and a links file that cannot be read at all.
  expect(await gapsFor(LINKED, UNREADABLE)).toEqual({ links: false, unreadable: 1 });
  expect(await gapsFor(UNREADABLE)).toEqual({ links: true, unreadable: 0 });
  // Verifier repro (f59108a1): a links file over 16 MiB was read whole and then said nothing. It
  // takes the same bounded read as linked Work, so the chat says its links could not be read.
  expect(await gapsFor(OVERSIZE)).toEqual({ links: true, unreadable: 0 });
  // Torn or older-shape bytes are absent: the record is simply not there, and nothing is said.
  expect(await gapsFor(LINKED, TORN)).toBeUndefined();
  expect(await gapsFor(LINKED, '{"targetKey":"x","value":{"note":"old"}}')).toBeUndefined();
  expect(await gapsFor('{"chat-1":{"documents":[], "works": [tor')).toBeUndefined();
  // No links is not a gap.
  expect(await gapsFor("{}")).toBeUndefined();
}, 60_000);

// Verifier repro (b75ddff5): the links writer had no limit, so recording one link into a file just
// under 16 MiB produced a file the reader then refused, and the chat warned. Read and write share
// the kind's bound: the write keeps nothing, says so, and the file stays readable as it was.
test("a links write that would cross the limit keeps nothing and the file stays readable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-thread-work-cap-"));
  try {
    const threadWork = openThreadWork(stateFixture(dir), () => []);
    const link = "/pods";
    // The link is one the store keeps: on an empty file it is recorded.
    expect(threadWork.remember("probe", [link])).toBe("kept");
    const file = join(dir, "thread-work.json");
    const shell = '{"pad":{"documents":[],"works":[]}}';
    // Compact, as the store writes it, ten bytes under the limit.
    const seed = shell.replace("pad", "p".repeat(16 * 1024 * 1024 - 10 - shell.length + 3));
    expect(Buffer.byteLength(seed)).toBe(16 * 1024 * 1024 - 10);
    await writeFile(file, seed);
    expect(threadWork.remember("chat-1", [link])).toBe("over-limit");
    expect(statSync(file).size).toBe(16 * 1024 * 1024 - 10);
    // Readable, so the chat has its (empty) links and nothing warns.
    expect(threadWork.context("chat-1")).toEqual({ documents: [], works: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
