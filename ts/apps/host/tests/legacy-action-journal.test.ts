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

test("PU-32: loading pre-retirement receipts preserves terminal verdicts and prevents reapply", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-retained-verdicts-"));
  const path = join(dir, "journal.jsonl");
  const states = [
    { state: "succeeded", result: { written: 42 } },
    { state: "failed", error: "refused", status: 409 },
    { state: "running" },
  ] as const;
  const caller = { kind: "human", via: "cli" } as const;
  const target = { kind: "host" } as const;
  const key = "test.write";
  const admission = (id: string) => ({ id, key, target, input: {} });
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
              effects: [],
              claims: [],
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
    const [success, failure] = states;
    for (const [id, expected] of [
      ["succeeded", success],
      ["failed", failure],
      ["running", { state: "incomplete", status: 503, result: null }],
    ] as const) {
      const row = await owner.recover(id);
      expect(row).toMatchObject({ ...expected, retirements: "unrecorded" });
      expect(await owner.invoke(admission(id), { caller, basis: null, resent: true })).toEqual(row);
    }
    const persisted = (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(persisted.at(-1)?.receipt?.body.value).toMatchObject({
      id: "running",
      state: "incomplete",
      status: 503,
      result: null,
    });
    expect(persisted).toHaveLength(entries.length + 2);
  } finally {
    await owner.close();
    await rm(dir, { recursive: true, force: true });
  }
});
