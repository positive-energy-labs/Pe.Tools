/**
 * The process the crash test kills. It ingests observation after observation and prints
 * `ACK <commit>` only after the store has reported that commit durable. The parent SIGKILLs it
 * at an arbitrary moment and then holds the store to every ACK it saw.
 */
import * as fs from "node:fs";
import { openStore } from "./backends.ts";
import { Project } from "./domain.ts";
import { buildModel, capture } from "./payload.ts";

const [backend, dir, projectId, rounds] = process.argv.slice(2) as [string, string, string, string];
const store = await openStore(backend, dir);
const project = new Project(store, projectId);
const author = { id: "alice", kind: "human" as const, name: "Alice" };
for (let i = 0; i < Number(rounds); i++) {
  const model = buildModel(`crash-${i}`, 45);
  const cap = capture(model, [0, 0, -100, 1000, 1000, 100], { modelVersion: `crash-${i}` });
  const r = await project.observe("alice/main", {
    author,
    at: `2026-12-18T10:${String(i).padStart(2, "0")}:00.000Z`,
    modelId: "crash-model",
    capture: cap,
    snapshots: [],
    captureRules: { ruleVersion: "lab", detail: "mesh", categories: [], tolerances: {} },
    opening: { incarnationId: "crash", openId: `open-${i}`, keyEpoch: 1 },
    documentKey: "rvt:file:crash",
    revision: i,
    session: {},
  });
  fs.writeSync(1, `ACK ${r.commit}\n`);
}
await store.close();
fs.writeSync(1, "DONE\n");
