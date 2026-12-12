import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, expect, test } from "vite-plus/test";
import { stateTree } from "@pe/host-contracts/node/service-identity";
import { openPeDb, peDbSchema } from "@pe/host-internal/sqlite";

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

  // Load pe-db-crash-loop's real check() without running its CLI entrypoint.
  const script = new URL("../scripts/pe-db-crash-loop.ts", import.meta.url);
  const source = readFileSync(script, "utf8");
  const cliStart = source.indexOf("\nconst [arg, rootArg");
  expect(cliStart, "expected CLI entrypoint marker in pe-db-crash-loop.ts").toBeGreaterThan(0);
  const harness = `${source.slice(0, cliStart)}\nconst { ActionJournal } = await import("../src/action-journal.ts");\nexport const __testCheck = check;\n`;
  const mod = (await createJiti(fileURLToPath(script), { moduleCache: false }).evalModule(harness, {
    filename: fileURLToPath(script),
    async: true,
  })) as {
    readonly __testCheck: (
      root: string,
      id: string,
      phase: "admission",
      floor: number,
    ) => Promise<{ readonly last: number; readonly commits: number }>;
  };

  const verdict = await mod.__testCheck(root, "attempt-populated", "admission", 0);
  expect(typeof verdict.commits).toBe("number");
  expect(verdict.commits).toBe(0);
  // Drizzle's node-sqlite session enables setReadBigInts(true); raw sql<number> returns BigInt.
  expect(typeof verdict.last).toBe("number");
  expect(verdict.last).toBe(3);
  expect(verdict.last + 1).toBe(4);
});
