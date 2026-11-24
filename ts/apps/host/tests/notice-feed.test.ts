import { hostState } from "../src/host-ownership.ts";
import { stateMachine } from "../../../tests/isolated-home/storage.ts";
import { notices as storedNotices } from "@pe/host-contracts/kinds";
import { dirname as storedParent } from "node:path";
import { stateTree } from "@pe/host-contracts/service-identity";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
/**
 * Slice 6 falsifier, one notice feed (ADR 0035 rule 7), host side: the `notices` Reading's first
 * frame is a `NoticeFeed` snapshot with every group present, built from the host's own stores.
 */
import { expect, test } from "vite-plus/test";
import { NOTICE_GROUPS, noticeFeedSchema, type ReadingFrame } from "@pe/agent-contracts";
import { createNoticeFeed } from "../src/notice-feed.ts";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteEarlierWork, noticeRows } from "../src/notice-feed.ts";

test("start census notices earlier Work once per folder without changing files", async () => {
  const user = mkdtempSync(join(tmpdir(), "pe-earlier-work-"));
  const notices = join(user, "state", "stored-notices.jsonl");
  const work = join(user, "Work");
  const file = join(work, "a.json");
  const bytes = Buffer.from('{"staged":"keep me"}\r\n');
  mkdirSync(work);
  writeFileSync(file, bytes);
  const before = statSync(file, { bigint: true });
  try {
    await noteEarlierWork(user, stateMachine(notices));
    const stored = storedNotices(stateMachine(storedParent(notices)));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ class: "keep", path: work });
    const text = `Work saved by an earlier version is at ${work}. This version no longer reads it. Nothing was changed or deleted. You may delete the folder.`;
    expect(stored[0]!.reason).toBe(text);
    const rows = noticeRows(
      { threads: [], receipts: [], works: [], machine: null, stored },
      Date.parse(stored[0]!.at),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.says).toBe(text);
    const feedBytes = readFileSync(notices);
    await noteEarlierWork(user, stateMachine(notices));
    expect(storedNotices(stateMachine(storedParent(notices)))).toHaveLength(1);
    expect(readFileSync(notices)).toEqual(feedBytes);
    expect(readdirSync(work)).toEqual(["a.json"]);
    expect(readFileSync(file)).toEqual(bytes);
    expect(statSync(file, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
    // A different file in the same folder is still the same finding, not a new digest.
    writeFileSync(join(work, "b.txt"), "also kept");
    await noteEarlierWork(user, stateMachine(notices));
    expect(storedNotices(stateMachine(storedParent(notices)))).toHaveLength(1);
  } finally {
    rmSync(user, { recursive: true, force: true });
  }
});

test("start census is silent for a missing or empty earlier Work folder", async () => {
  const user = mkdtempSync(join(tmpdir(), "pe-no-earlier-work-"));
  const notices = join(user, "state", "stored-notices.jsonl");
  try {
    await noteEarlierWork(user, stateMachine(notices));
    expect(storedNotices(stateMachine(storedParent(notices)))).toEqual([]);
    mkdirSync(join(user, "Work", "empty"), { recursive: true });
    await noteEarlierWork(user, stateMachine(notices));
    expect(storedNotices(stateMachine(storedParent(notices)))).toEqual([]);
    writeFileSync(join(user, "Work", "empty", "nested.txt"), "kept");
    await noteEarlierWork(user, stateMachine(notices));
    expect(storedNotices(stateMachine(storedParent(notices)))).toHaveLength(1);
    expect(readFileSync(join(user, "Work", "empty", "nested.txt"), "utf8")).toBe("kept");
  } finally {
    rmSync(user, { recursive: true, force: true });
  }
});

test("red (slice 6 seam c): the notices Reading serves one grouped feed snapshot", () => {
  const frames: ReadingFrame[] = [];
  let feed: ReturnType<typeof createNoticeFeed>;
  try {
    feed = createNoticeFeed({
      build: () => ({ id: 0, tray: false, rows: [] }),
      commit: (built) => built,
      subscribe: () => () => {},
    });
  } catch (error) {
    throw new Error(`slice 6 gap: ${String(error)}`);
  }
  const release = feed.observe({ kind: "notices" }, (frame) => frames.push(frame), null);
  expect(release, "the feed must own { kind: 'notices' }").toBeTypeOf("function");
  const first = frames[0];
  expect(first?.kind).toBe("snapshot");
  const parsed = noticeFeedSchema.parse((first as { value: unknown }).value);
  for (const group of NOTICE_GROUPS)
    expect(parsed.rows.filter((row) => row.group === group)).toEqual([]);
  release!();
  feed.close();
});

// Mutant, run red once (2026-11-11): `noteNoFirmHome` returns before its `noteStored` call.
test("no firm home posts one Settings notice, and it draws as one row", async () => {
  const { mkdtempSync } = await import("../../../tests/isolated-home/storage.ts");
  const { rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { noteNoFirmHome, noticeRows } = await import("../src/notice-feed.ts");
  const dir = mkdtempSync(join(tmpdir(), "pe-firm-notice-"));
  const notices = join(dir, "stored-notices.jsonl");
  const firm = join("04 PE Software Files", "Pe.Tools");
  const looked = [join("G:", "Shared drives", "*", firm), join("G:", firm)];
  try {
    // A bound firm home, and a probe that looked nowhere, say nothing.
    noteNoFirmHome({ root: join("G:", firm), looked }, stateMachine(notices));
    noteNoFirmHome({ root: null, looked: [] }, stateMachine(notices));
    expect(storedNotices(stateMachine(storedParent(notices)))).toEqual([]);
    // Unbound: one notice, however often the host starts.
    noteNoFirmHome({ root: null, looked }, stateMachine(notices));
    noteNoFirmHome({ root: null, looked }, stateMachine(notices));
    const stored = storedNotices(stateMachine(storedParent(notices)));
    expect(stored).toHaveLength(1);
    const rows = noticeRows(
      { threads: [], receipts: [], works: [], machine: null, stored },
      Date.parse(stored[0]!.at),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      group: "failed",
      verb: "not found",
      what: "Firm home",
      revision: 0,
    });
    expect(rows[0]!.says).toBe("Set your firm home in Settings");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Both notice writers and the feed reader must agree on the machine's one notice file.
test("outbox and host writers post to the notice feed's contract path", async () => {
  const { readOutbox, writeOutbox } = await import("@pe/runtime/context");
  const { runtimeRoot, resolveLaneAndRoot } = await import("@pe/runtime/runtime-owner");
  const { hostOwnership } = await import("../src/host-ownership.ts");
  const { noteNoFirmHome } = await import("../src/notice-feed.ts");
  const { createHash } = await import("node:crypto");
  const { dirname } = await import("node:path");
  const slot = `notice-path-${crypto.randomUUID()}`;
  const file = join(
    runtimeRoot(),
    "state",
    resolveLaneAndRoot().serviceName,
    "invocation-outbox",
    `${createHash("sha256").update(slot).digest("hex")}.json`,
  );
  expect(runtimeRoot()).toBe(hostOwnership.rootPath);
  expect(hostState().notices).toBe(stateTree(runtimeRoot()).notices);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "{torn");
  const looked = [slot];
  try {
    expect(() => readOutbox(slot)).toThrow(file);
    expect(() => writeOutbox(slot, { id: slot })).toThrow(file);
    noteNoFirmHome({ root: null, looked });
    const notices = storedNotices(stateMachine(storedParent(hostState().notices)));
    expect(notices.filter((notice) => notice.path === file)).toMatchObject([
      { class: "keep", place: "Pending action" },
    ]);
    expect(notices.some((notice) => notice.reason === "Set your firm home in Settings")).toBe(true);
  } finally {
    rmSync(file, { force: true });
  }
});

test("model recovery shows one notice per document for a shared backup", () => {
  const root = mkdtempSync(join(tmpdir(), "pe-model-recovery-notices-"));
  try {
    const machine = stateMachine(root);
    const path = join(root, "duct-losses.txt");
    const at = "2026-11-20T00:00:00Z";
    mkdirSync(storedParent(machine.notices), { recursive: true });
    writeFileSync(
      machine.notices,
      ["project:a", "project:b"]
        .map((documentKey) =>
          JSON.stringify({
            class: "keep",
            place: documentKey + " / duct-losses",
            documentKey,
            path,
            sha256: "a".repeat(64),
            reason: "Kept at " + path + " before replacing the model record.",
            at,
          }),
        )
        .join("\n"),
    );
    const rows = noticeRows(
      { threads: [], receipts: [], works: [], machine: null, stored: storedNotices(machine) },
      Date.parse(at),
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    expect(rows.map((row) => row.says)).toEqual(
      Array(2).fill("Kept at " + path + " before replacing the model record."),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
