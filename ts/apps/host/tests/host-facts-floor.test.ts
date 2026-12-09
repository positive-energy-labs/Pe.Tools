import { peDbSchema } from "@pe/host-internal/sqlite";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { pruneJournal } from "../src/journal-rows.ts";
import { hostFactsFixture, peDbFixture } from "./storage.ts";

/** One `host_fact` receipt row of `body.kind`, as the journal commits it. */
const seedFact = (directory: string, id: string, bodyKind: "action" | "telemetry") =>
  (
    peDbFixture(directory)
      .raw.prepare(
        "INSERT INTO host_fact (kind, payload_json, created_ms) VALUES ('receipt', ?, 0) RETURNING seq",
      )
      .get(JSON.stringify({ id, body: { kind: bodyKind } })) as { readonly seq: number }
  ).seq;

test("selective pruning below a kept row advances the floor and reads as a gap", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pe-host-facts-floor-"));
  const kept = seedFact(directory, "kept-action", "action");
  const expired = seedFact(directory, "expired-telemetry", "telemetry");
  const last = seedFact(directory, "newest-action", "action");
  const facts = hostFactsFixture(directory);
  expect(facts.floor, "nothing pruned: the oldest row is the floor").toBe(kept);
  expect(facts.read(kept - 1).gap).toBe(false);

  await pruneJournal(peDbFixture(directory), { facts: ["expired-telemetry"], mappings: [] });

  // The kept action row still holds `min(seq)`; only the watermark can tell the reader it missed one.
  expect(facts.floor).toBe(expired + 1);
  const behind = facts.read(kept);
  expect(behind.gap, "a reader that applied the kept row missed the pruned one").toBe(true);
  expect(facts.read(expired).gap, "a reader past the pruned row resumes cleanly").toBe(false);

  // The watermark is monotonic: a later prune of nothing never lowers it.
  await pruneJournal(peDbFixture(directory), { facts: [], mappings: [] });
  expect(facts.floor).toBe(expired + 1);
  expect(facts.last).toBe(last);
});

test("publication crosses a page boundary before advancing the pruning floor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pe-host-facts-pages-"));
  const facts = hostFactsFixture(directory);
  expect(facts.last).toBe(0);
  const event = { kind: "reading", key: "inventory" };
  const { hostFact } = peDbSchema;
  const db = peDbFixture(directory);
  db.transaction("seed facts", (tx) => {
    const row = { kind: event.kind, payloadJson: JSON.stringify(event), createdMs: 0 };
    tx.insert(hostFact)
      .values({ seq: 1, ...row })
      .run();
    for (let seq = 50_002; seq < 51_004; seq++)
      tx.insert(hostFact)
        .values({ seq, ...row })
        .run();
  });
  const seen: number[] = [];
  facts.subscribe(({ seq }) => seen.push(seq));
  facts.publish();
  await facts.flush();
  expect(seen).toHaveLength(1_003);
  expect(seen[0]).toBe(1);
  expect(seen.at(-1)).toBe(51_003);
  expect(facts.floor).toBe(50_002);
  expect(facts.read(0)).toMatchObject({ gap: true });
});
