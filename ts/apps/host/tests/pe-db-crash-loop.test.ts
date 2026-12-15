import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { openPeDb, peDbSchema } from "@pe/host-internal/sqlite";
// The real check(), imported at collection: no per-test jiti load of the host graph (SCT-57).
import { check } from "../scripts/pe-db-crash-loop.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("pe-db-crash-loop check decodes host_fact max(seq) as a JS number on a populated pe.db", async () => {
  const root = mkdtempSync(join(tmpdir(), "pe-crash-loop-check-"));
  roots.push(root);
  const dbPath = join(stateTree(root).directory("crash").path, "pe.db");
  const { hostFact } = peDbSchema;
  const db = openPeDb(dbPath);
  try {
    db.transaction("seed populated host_fact", (tx) => {
      for (const key of ["inventory", "machine", "shell"]) {
        tx.insert(hostFact)
          .values({
            kind: "reading",
            payloadJson: JSON.stringify({ kind: "reading", key }),
            createdMs: 1_700_000_000_000,
          })
          .run();
      }
    });
  } finally {
    db.close();
  }

  const verdict = await check(root, "attempt-populated", "admission", 0);
  expect(typeof verdict.commits).toBe("number");
  expect(verdict.commits).toBe(0);
  // Drizzle's node-sqlite session enables setReadBigInts(true); raw sql<number> returns BigInt.
  expect(typeof verdict.last).toBe("number");
  expect(verdict.last).toBe(3);
  expect(verdict.last + 1).toBe(4);
});
