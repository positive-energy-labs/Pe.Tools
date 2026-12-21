import { sharedPeDb } from "@pe/host-internal/sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { converted, PLACEMENT_REPORT } from "../../../packages/host-core/tests/j11-fixtures.ts";
import { rehearsalOutcome } from "../../../packages/host-core/tests/j9-fixtures.ts";
import { mintContext } from "../src/page-identity.ts";
import { bootSpaceHost } from "./space-host.ts";
import { DOC, FENCE, stage } from "./space-snapshot-fixtures.ts";

const [, , stateRoot, run] = process.argv;
if (!stateRoot || !run) throw Error("Missing isolated root or run");
const human = mintContext({ kind: "human", via: "local" });
const host = await bootSpaceHost({
  stateRoot,
  doc: DOC,
  fence: FENCE,
  sessions: true,
  reply: (key) =>
    key === "rehearsal.native-run"
      ? rehearsalOutcome(
          {
            run,
            alternative,
            recipeSha256: "a".repeat(64),
            documentKey: DOC,
            openingFence: FENCE,
            createdUniqueIds: [],
          },
          {
            placementDraft: { generation: converted(DOC).generation, digest: "checked" },
            placementReport: PLACEMENT_REPORT,
            region: region.receipt,
          },
        )
      : null,
});
const region = stage(host.stateDir, {});
const point = await host.http("/pe/history", { kind: "captured", document: DOC }, human);
const fork = await host.http(
  "/pe/alternatives",
  { document: DOC, point: point.json.id, name: "Winner" },
  human,
);
const alternative = { id: fork.json.alternativeId, revision: 0 };
// The SQLite transaction is synchronous. Kill at the first yield after the run insert,
// while the host still owes region ingestion and a response to /call.
const db = sharedPeDb(host.dbPath).raw;
db.function("interrupt_run", () => {
  queueMicrotask(() => {
    if (db.isTransaction) throw Error("Interrupted inside the transaction");
    writeFileSync(join(stateRoot, "committed"), region.folder);
    process.kill(process.pid, "SIGKILL");
  });
  return null;
});
db.exec(`CREATE TEMP TRIGGER interrupt AFTER INSERT ON kv
         WHEN NEW.ns = 'rehearsal_run' AND instr(NEW.key,'/')=0 BEGIN SELECT interrupt_run(); END`);
const answer = await host.http(
  "/call",
  {
    key: "rehearsal.run",
    request: { run, alternative, kind: "placement-commit", placement: { level: "Level 9" } },
  },
  human,
  { document: DOC },
);
throw Error("Expected an interrupted request, received " + answer.text);
