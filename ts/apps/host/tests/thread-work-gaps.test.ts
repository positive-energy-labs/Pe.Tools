import { documentKeySchema } from "@pe/host-contracts/agent";
import { workStoreFixture } from "./storage.ts";
import { stateFixture, stateMachine } from "../../../tests/isolated-home/storage.ts";
import { mkdtempWork as mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { hostOwnership } from "../src/host-ownership.ts";
import { statSync } from "node:fs";
import { mkdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { bindWork, workKey } from "@pe/host-contracts/agent";
import { createPeRoutes } from "../src/pe-routes.ts";
import { openThreadWork } from "../src/thread-work-context.ts";

// Review 2026-12-01: a chat's Work gaps reach its row through the production readers: the Work
// census joined to the saved links file. Per the owner's ruling, links that do not decode are
// absent (no gap); links that cannot be read at all are a gap. `UNREADABLE` puts a folder at the
// name, so the read itself fails. Work is a `pe.db` row, which always reads; a row its route's
// decoder rejects is the one Work gap left.
const UNREADABLE = Symbol("unreadable");
/** A links file one byte over the 16 MiB bound that Work records also have. */
const OVERSIZE = Symbol("oversize");
const LINKED = '{"chat-1":{"documents":[],"works":[{"key":$KEY,"documentId":null}]}}';
async function gapsFor(links: string | typeof UNREADABLE | typeof OVERSIZE, record?: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "pe-thread-work-gaps-"));
  const key = bindWork("thread-work-gaps", documentKeySchema.parse("test"));
  const spec = {
    route: key.route,
    scopeKind: "document" as const,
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
    const store = workStoreFixture(work);
    if (record !== undefined)
      await store.setState({ targetKey: workKey(key), route: key.route, value: record });
    if (links === UNREADABLE) await mkdir(join(saved, "thread-work.json"));
    else if (links === OVERSIZE) {
      await writeFile(join(saved, "thread-work.json"), "{}");
      await truncate(join(saved, "thread-work.json"), 16 * 1024 * 1024 + 1);
    } else
      await writeFile(join(saved, "thread-work.json"), links.replace("$KEY", JSON.stringify(key)));
    const threadWork = openThreadWork(stateFixture(saved), () => []);
    const app = createPeRoutes({
      store,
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

const envelope = (doc: unknown) => ({ version: 1, schemaVersion: 2, revision: 1, doc });

test("a chat says when its linked Work or its links cannot be read; undecodable links are absent", async () => {
  // A links file that cannot be read at all.
  expect(await gapsFor(UNREADABLE)).toEqual({ links: true, unreadable: 0 });
  // Verifier repro (f59108a1): a links file over 16 MiB was read whole and then said nothing. It
  // takes the same bounded read as linked Work, so the chat says its links could not be read.
  expect(await gapsFor(OVERSIZE)).toEqual({ links: true, unreadable: 0 });
  // Torn links are absent: nothing is linked, and nothing is said.
  expect(await gapsFor('{"chat-1":{"documents":[], "works": [tor')).toBeUndefined();
  // No links is not a gap; neither is linked Work that decodes.
  expect(await gapsFor("{}")).toBeUndefined();
  expect(await gapsFor(LINKED, envelope({ note: "kept" }))).toBeUndefined();
  // Linked Work its decoder rejects is a gap, and the chat keeps saying so until restart.
  expect(await gapsFor(LINKED, envelope({ note: 5 }))).toEqual({ links: false, unreadable: 1 });
}, 60_000);

// Verifier repro (b75ddff5): the links writer had no limit, so recording one link into a file just
// under 16 MiB produced a file the reader then refused, and the chat warned. Read and write share
// the kind's bound: the write keeps nothing, says so, and the file stays readable as it was.
test("a links write that would cross the limit keeps nothing and the file stays readable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-thread-work-cap-"));
  try {
    const threadWork = openThreadWork(stateFixture(dir), () => []);
    // A Place with no document or file links no Work; a document Place does.
    const link = `/families?target=${encodeURIComponent("C:/Models/gap.rvt")}`;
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
