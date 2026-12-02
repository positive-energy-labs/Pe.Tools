import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { journalAt } from "./effect-test.ts";
import { randomUUID } from "node:crypto";
import { readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vite-plus/test";

// The no-legacy ruling retires import/archive, not current-epoch recovery authority.
// Current-row interrupted recovery stays covered by the action/recording witnesses.
test.each([4, 5, 6, 7])(
  "journal epoch %s is discarded without conversion, archive or resumed authority",
  async (version) => {
    const dir = await mkdtemp(join(tmpdir(), "pe-retired-journal-"));
    try {
      const path = join(dir, "journal.jsonl");
      const oldAction = randomUUID();
      const bytes = [
        JSON.stringify({ version }),
        JSON.stringify({ mapping: [JSON.stringify(["action", "old-action"]), oldAction] }),
        "unsupported old row payload",
        "",
      ].join("\n");
      await writeFile(path, bytes, "utf8");
      const owner = journalAt(path, Date.now);
      expect(await owner.list()).toEqual([]);
      // The obsolete bytes remain until an explicit journal write.
      expect(await readdir(dir)).toEqual(["journal.jsonl"]);
      expect(await readFile(path, "utf8")).toBe(bytes);
      const current = await owner.actionJoin("old-action");
      expect(current.actionId).not.toBe(oldAction);
      expect(JSON.parse((await readFile(path, "utf8")).split("\n")[0]!)).toEqual({
        version: 8,
        discarded: expect.any(String),
      });
      expect(await journalAt(path, Date.now).actionJoin("old-action")).toEqual(current);
      expect(await journalAt(path, Date.now).list()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("pre-retirement receipts are dropped while valid mappings and the replay cutoff stay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-retained-verdicts-"));
  const path = join(dir, "journal.jsonl");
  const states = [
    { state: "succeeded", result: { written: 42 } },
    { state: "failed", error: "refused", status: 409 },
    { state: "running" },
  ] as const;
  const caller = { kind: "human", via: "cli" } as const;
  const admission = (id: string) =>
    ({ id, key: "test.write", target: { kind: "host" }, input: {} }) as const;
  const entries = states.flatMap((state) => {
    const { state: id } = state;
    const actionId = randomUUID();
    const requestId = randomUUID();
    const at = "2026-11-17T22:56:00Z";
    return [
      { mapping: [JSON.stringify(["action", id]), actionId] },
      { mapping: [JSON.stringify(["action-request", id]), requestId] },
      {
        receipt: {
          schema: 1,
          id: randomUUID(),
          revision: 1,
          at,
          stamp: null,
          join: { actionId, requestId },
          body: {
            kind: "action",
            value: {
              ...admission(id),
              caller,
              basis: null,
              startedAt: at,
              prepared: { state: "ready", value: {} },
              recovery: [],
              steps: [],
              ...state,
            },
          },
        },
      },
    ];
  });
  const bytes =
    [{ version: 8 }, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  await writeFile(path, bytes);
  const owner = journalAt(path, Date.now);
  try {
    expect(await owner.list()).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(bytes);
    const expected = entries[0]!.mapping![1];
    expect((await owner.actionJoin("succeeded")).actionId).toBe(expected);
  } finally {
    await owner.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a repaired journal is decoded by the same owner after a rejected read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-journal-repaired-"));
  const path = join(dir, "journal.jsonl");
  const owner = journalAt(path, Date.now);
  try {
    await writeFile(path, "{torn");
    expect(await owner.list()).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("{torn");
    const id = randomUUID();
    await writeFile(
      path,
      '{"version":8}\n' +
        JSON.stringify({ mapping: [JSON.stringify(["action", "repaired"]), id] }) +
        "\n",
    );
    expect((await owner.actionJoin("repaired")).actionId).toBe(id);
  } finally {
    await owner.close();
    await rm(dir, { recursive: true, force: true });
  }
});
