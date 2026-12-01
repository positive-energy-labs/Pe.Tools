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
      await writeFile(
        path,
        [
          JSON.stringify({ version }),
          JSON.stringify({ mapping: [JSON.stringify(["action", "old-action"]), oldAction] }),
          "unsupported old row payload",
          "",
        ].join("\n"),
        "utf8",
      );
      const owner = journalAt(path, Date.now);
      expect(await owner.list()).toEqual([]);
      // No archive or converted uncertain command survives: the folder holds only the fresh journal,
      // which is one header line that records the discard for the replay guard.
      expect(await readdir(dir)).toEqual(["journal.jsonl"]);
      expect((await readFile(path, "utf8")).trim().split("\n")).toHaveLength(1);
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
  await writeFile(
    path,
    [{ version: 8 }, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
  const owner = journalAt(path, Date.now);
  try {
    expect(await owner.list()).toEqual([]);
    const persisted = (await readFile(path, "utf8")).trim().split("\n");
    expect(persisted.slice(1).map((line) => JSON.parse(line))).toEqual(
      entries.filter((entry) => "mapping" in entry),
    );
    expect(JSON.parse(persisted[0]!)).toMatchObject({ version: 8, discarded: expect.any(String) });
  } finally {
    await owner.close();
    await rm(dir, { recursive: true, force: true });
  }
});
