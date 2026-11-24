import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

function tla(value: unknown): string {
  if (value === null) return '"null"';
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "<<" + value.map(tla).join(", ") + ">>";
  if (typeof value !== "object") throw Error("Shell trace is not JSON");
  const fields = Object.entries(value).map(
    ([key, field]) => "(" + tla(key) + " :> " + tla(field) + ")",
  );
  return fields.length ? "(" + fields.join(" @@ ") + ")" : "[k \\in {} |-> k]";
}

const input = process.argv[2];
if (!input || !process.env.PE_TLA_LOG) throw Error("Provide a capture and set PE_TLA_LOG");
const capture = readFileSync(input, "utf8").trim();
const prefix = "pe-runtime-trace ";
const tagged = capture.split(/\r?\n/).filter((line) => line.startsWith(prefix));
const rows = tagged.length
  ? tagged.map((line) => JSON.parse(line.slice(prefix.length)))
  : JSON.parse(capture);
const shellEvents = z
  .array(
    z.looseObject({
      kind: z.string(),
      lineage: z.array(z.unknown()).optional(),
      transfer: z
        .looseObject({
          kind: z.string(),
          frames: z.array(z.looseObject({ domain: z.string() })),
        })
        .optional(),
    }),
  )
  .parse(rows)
  .filter((event) => /^shell-(?:commit|delivery|act|dispatch)$/.test(event.kind));
const firstFull = shellEvents.findIndex(
  (event) => event.kind === "shell-delivery" && event.transfer?.kind === "full",
);
if (firstFull < 0) throw Error("Shell capture did not reach a full delivery");
const events = shellEvents.slice(firstFull);
const act = events.findIndex((event) => event.kind === "shell-act");
const dispatch = events.findIndex((event) => event.kind === "shell-dispatch");
if (act < 0 || dispatch < 0)
  throw Error("Shell capture needs both a shell-act and a shell-dispatch");
const index = events.findIndex((event) => event.kind === "shell-commit" && event.lineage?.length);
if (index < 0) throw Error("Shell capture did not reach the lineage commit");
const chain = (events[index]?.lineage?.length ?? 0) > 1;
const places =
  events[index]?.transfer?.frames.findIndex((frame) => frame.domain === "Places") ?? -1;
if (places < 0) throw Error("Lineage commit did not carry the moved Places");

const delta = events.findIndex(
  (event) => event.kind === "shell-delivery" && event.transfer?.kind === "delta",
);
const gap = "SkippedDelta == [Events EXCEPT ![" + (delta + 1) + "].transfer.sequence = @ + 1]";
const name = "TraceShellReadingsWitness";
const model = [
  "---- MODULE " + name + " ----",
  "EXTENDS TraceShellReadings",
  "Events == " + tla(events),
  `BadAct == [Events EXCEPT ![${act + 1}].result = ("kind" :> "refused" @@ "reason" :> "stale-fence")]`,
  `BadDispatch == [Events EXCEPT ![${dispatch + 1}].outcome = ("kind" :> "refused" @@ "reason" :> "missing")]`,
  "ExactInventory(i) == seen[i].Inventory.basis",
  "SplitLineage == [Events EXCEPT ![" +
    (index + 1) +
    "].transfer.frames[" +
    (places + 1) +
    "].outcome.value.fields = [k \\in {} |-> k]]",
  ...(chain ? [`MissingIntermediate == [Events EXCEPT ![${index + 1}].lineage = Tail(@)]`] : []),
  ...(delta >= 0 ? [gap] : []),
  "====",
].join("\n");
const cfg = (trace: string) =>
  "INIT TraceInit\nNEXT TraceNext\nCONSTANT Trace <- " + trace + "\nINVARIANT TraceConforms\n";
const files = {
  [name + ".tla"]: model,
  [name + ".cfg"]: cfg("Events"),
  [name + "__Mutant_UncheckedAct.cfg"]: "\\* target: TraceConforms\n" + cfg("BadAct"),
  [name + "__Mutant_UncheckedDispatch.cfg"]: "\\* target: TraceConforms\n" + cfg("BadDispatch"),
  [name + "__Mutant_ExactInventory.cfg"]:
    "\\* target: TraceConforms\n" + cfg("Events") + "CONSTANT InventoryLow <- ExactInventory\n",
  [name + "__Mutant_SplitLineage.cfg"]: "\\* target: TraceConforms\n" + cfg("SplitLineage"),
  ...(delta >= 0
    ? { [name + "__Mutant_SkippedDelta.cfg"]: "\\* target: TraceConforms\n" + cfg("SkippedDelta") }
    : {}),
  ...(chain
    ? {
        [name + "__Mutant_MissingIntermediate.cfg"]:
          "\\* target: TraceConforms\n" + cfg("MissingIntermediate"),
      }
    : {}),
};
const written: string[] = [];
try {
  for (const [file, body] of Object.entries(files)) {
    const path = resolve(import.meta.dirname, file);
    writeFileSync(path, body, { flag: "wx" });
    written.push(path);
  }
  const run = spawnSync(
    process.execPath,
    ["tools/kernel-tla/run-tlc.ts", "check", name, "--mutants"],
    {
      stdio: "inherit",
    },
  );
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  for (const path of written) unlinkSync(path);
}
