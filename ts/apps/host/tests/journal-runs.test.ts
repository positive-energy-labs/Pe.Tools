import { ObservationFiles } from "@pe/host-internal/observation-files";
import { stateFixture } from "../../../tests/isolated-home/storage.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { detachedBridge, settle, testRegistry, journalAt, testOffer } from "./effect-test.ts";
import { mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { type ActionJournal } from "../src/action-journal.ts";
import { bindControl } from "../src/control.ts";
import { type Caller } from "@pe/agent-contracts";

const run = { thread: "thread", turn: "turn" };
const caller: Caller = { kind: "pea", context: "host-minted", thread: run.thread, run, root: run };
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { NodeServices } from "@effect/platform-node";
import { bindCommandRuntime } from "../src/command-registry.ts";
import { saveMember } from "../src/settings.ts";
import { podMemberSaveRequestSchema } from "@pe/host-contracts/operation-types";

const terminalAppend = vi.hoisted(() => ({ close: undefined as (() => void) | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const write = handle.write.bind(handle);
      if (args[1] === "r+") {
        handle.write = (async (
          buffer: Buffer,
          offset: number,
          length: number,
          position: number,
        ) => {
          const result = await write(buffer, offset, length, position);
          if (
            terminalAppend.close &&
            buffer
              .subarray(offset, offset + result.bytesWritten)
              .toString()
              .trim()
              .split("\n")
              .some((line) => JSON.parse(line).receipt?.body?.value?.state === "succeeded")
          )
            terminalAppend.close();
          return result;
        }) as typeof handle.write;
      }
      return handle;
    },
  };
});

// Only external native facts are absent. The command, preparation, probes and writer are real.
async function files() {
  const dir = await mkdtemp(join(tmpdir(), "pe-save-run-"));
  const podsRoot = join(dir, "Pods");
  await mkdir(join(podsRoot, "design"), { recursive: true });
  await writeFile(join(podsRoot, "design", "pod.json"), JSON.stringify({ id: "design" }));
  for (const file of ["a.txt", "b.txt", "c.txt"])
    await writeFile(join(podsRoot, "design", file), "original");
  const runs = testRegistry();
  runs.register(run);
  bindControl({ runs, acquired: () => null });
  const bridge = detachedBridge();
  const captures = new ObservationFiles(
    stateFixture(join(dir, "captures")),
    join(dir, "aps.json"),
    () => new Date().toISOString(),
  );
  const path = join(dir, "journal.jsonl");
  let writes = 0,
    loseResult = false;
  const compose = (owner: ActionJournal) =>
    bindCommandRuntime(owner, bridge, testOffer(captures), { podsRoot }, (key, input) =>
      Effect.gen(function* () {
        if (key !== "pod.member.save") throw Error(`Unexpected local operation ${key}`);
        writes++;
        const saved = yield* saveMember(
          Schema.decodeUnknownSync(podMemberSaveRequestSchema)(input),
          { podsRoot },
        );
        if (loseResult) {
          loseResult = false;
          return yield* Effect.fail(Error("File result lost after commit"));
        }
        return saved;
      }),
    );
  const journal = journalAt(path, Date.now, () => null, 1);
  compose(journal);

  const input = (file = "a.txt", content = "reviewed") => ({
    pod: "design",
    path: file,
    content,
    expectedSha256: createHash("sha256").update("original").digest("hex"),
  });
  const request = (id: string, file = "a.txt") => ({
    id,
    key: "pod.member.save",
    target: { kind: "host" as const },
    input: input(file),
  });
  return {
    dir,
    path,
    journal,
    runs,
    request,
    compose,
    writes: () => writes,
    loseResult: () => {
      loseResult = true;
    },
    read: (file = "a.txt") => readFile(join(podsRoot, "design", file), "utf8"),
    edit: (bytes: string) => writeFile(join(podsRoot, "design", "a.txt"), bytes),
    async close() {
      runs.closeAll();
      await journal.close();
      await captures.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a Pea action receipt keeps its thread and turn joins after a journal reload", async () => {
  const f = await files();
  try {
    await f.journal.invoke(f.request("joined-action"), { caller, basis: null });
    expect((await f.journal.wait("joined-action")).state).toBe("succeeded");
    const [committed] = await f.journal.read({ kinds: ["action"] });
    expect(committed?.join).toMatchObject({
      threadId: expect.any(String),
      turnId: expect.any(String),
    });
    await f.journal.close();

    const restarted = journalAt(f.path, Date.now);
    try {
      expect(await restarted.read({ kinds: ["action"] })).toEqual([committed]);
    } finally {
      await restarted.close();
    }
  } finally {
    await f.close();
  }
});

test("Pea's real member saves ask nobody, freeze input and preserve identity through compaction and restart", async () => {
  const f = await files();
  const crossing = { caller, basis: null };
  try {
    const a = f.request("a"),
      b = f.request("b", "b.txt");
    await f.journal.invoke(a, crossing);
    await f.journal.invoke(b, crossing);
    a.input.content = "caller mutation";
    const [done, other] = await Promise.all([f.journal.wait("a"), f.journal.wait("b")]);
    expect([done.state, other.state], JSON.stringify([done, other])).toEqual([
      "succeeded",
      "succeeded",
    ]);
    if (done.state !== "succeeded" || other.state !== "succeeded")
      throw Error("Member saves did not commit");
    await f.journal.invoke(f.request("a"), crossing);
    expect(await f.read()).toBe("reviewed");
    expect(await f.read("b.txt")).toBe("reviewed");
    f.loseResult();
    await f.journal.invoke(f.request("uncertain", "c.txt"), {
      caller: { kind: "human", via: "local" },
      basis: null,
    });
    expect((await f.journal.wait("uncertain")).state).toBe("unknown");
    expect(await f.read("c.txt")).toBe("reviewed");
    for (let i = 0; i < 8; i++) await f.journal.recordFact({ kind: "turn", phase: "started" });
    f.runs.closeAll();
    const restarted = journalAt(f.path, Date.now);
    f.compose(restarted);
    expect((await restarted.read({ kinds: ["turn"] })).length).toBeLessThanOrEqual(2);
    expect((await restarted.list()).map((row) => row.id).sort()).toEqual(["a", "b", "uncertain"]);
    expect((await readFile(f.path, "utf8")).trim().split("\n").length).toBeLessThan(30);
    expect((await restarted.invoke(f.request("a"), crossing)).state).toBe("succeeded");
    expect((await restarted.list(undefined, "uncertain"))[0]!.state).toBe("unknown");
    expect(f.writes()).toBe(3);
    await expect(restarted.invoke(a, crossing)).rejects.toThrow("conflicts");
    await expect(restarted.readFor({ kind: "anonymous" }, undefined, "a")).rejects.toThrow(
      "Authenticate",
    );
    await expect(
      restarted.readFor(
        {
          ...caller,
          context: "other",
          thread: "other",
          root: { thread: "other", turn: "foreign" },
        },
        undefined,
        "a",
      ),
    ).rejects.toThrow("another authenticated");
    await restarted.close();
  } finally {
    await f.close();
  }
});

test("a run close queued during terminal persistence leaves the finished action alone", async () => {
  const f = await files();
  try {
    terminalAppend.close = () => f.runs.close(run, "stopped");
    await f.journal.invoke(f.request("finishing"), { caller, basis: null });
    expect(await f.journal.wait("finishing")).toMatchObject({ state: "succeeded" });
    await f.journal.recordFact({ kind: "turn", phase: "finished" });
    expect((await f.journal.list(undefined, "finishing"))[0]?.cancellationRequested).toBeFalsy();
  } finally {
    terminalAppend.close = undefined;
    await f.close();
  }
});

// The run registry is what Stop and `run.closed` need (ADR 0038): a run that is not open admits nothing.
test.each(["stop", "child-completed", "restart"] as const)(
  "a Pea save after %s is refused run.closed and leaves real member bytes unchanged",
  async (mode) => {
    const f = await files();
    const child = { thread: "child", turn: "child-turn" };
    f.runs.register(child, [run]);
    const author: Caller =
      mode === "child-completed"
        ? { kind: "pea", context: "child", thread: child.thread, run: child, root: run }
        : caller;
    try {
      if (mode === "stop") f.runs.close(run, "stopped");
      if (mode === "child-completed") f.runs.close(child, "completed");
      if (mode === "restart") f.runs.closeAll();
      await expect(
        f.journal.invoke(f.request("late"), { caller: author, basis: null }),
      ).rejects.toThrow(/run\.closed/);
      expect(await f.journal.list(undefined, "late")).toEqual([]);
      expect(await f.read()).toBe("original");
      expect(f.writes()).toBe(0);
    } finally {
      await f.close();
    }
  },
);

test("a human press and a Pea save both commit directly; a consumed member edit refuses before the writer", async () => {
  const f = await files();
  try {
    await f.journal.invoke(f.request("human", "b.txt"), {
      caller: { kind: "human", via: "local" },
      basis: null,
    });
    expect(await f.journal.wait("human")).toMatchObject({ state: "succeeded" });
    expect(await f.read("b.txt")).toBe("reviewed");
    await f.edit("external edit");
    await f.journal.invoke(f.request("stale"), { caller, basis: null });
    expect(await f.journal.wait("stale")).toMatchObject({
      state: "failed",
      notDispatched: true,
      refusal: { kind: "stale" },
    });
    expect(await f.read()).toBe("external edit");
    expect(f.writes()).toBe(1);
  } finally {
    await f.close();
  }
});
