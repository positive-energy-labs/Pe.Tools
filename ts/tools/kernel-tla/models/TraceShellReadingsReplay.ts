import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

function tla(value: unknown): string {
  if (value === null) return "JsonNull";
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
      applying: z.boolean().optional(),
      act: z
        .looseObject({
          kind: z.string(),
          mark: z.enum(["delivered", "seen"]).optional(),
        })
        .optional(),
      lineage: z
        .array(z.looseObject({ kind: z.string(), toKey: z.string().optional() }))
        .optional(),
      result: z.looseObject({ kind: z.string() }).optional(),
      outcome: z.looseObject({ kind: z.string() }).optional(),
      transfer: z
        .looseObject({
          kind: z.string(),
          frames: z.array(z.looseObject({ domain: z.string() })),
        })
        .optional(),
    }),
  )
  .parse(rows)
  .filter((event) => /^shell-(?:commit|delivery|act|dispatch|lineage)$/.test(event.kind));
const firstFull = shellEvents.findIndex(
  (event) => event.kind === "shell-delivery" && event.transfer?.kind === "full",
);
if (firstFull < 0) throw Error("Shell capture did not reach a full delivery");
// The first delivery supplies a complete cut. Earlier commits supply its Inventory history.
const inventoryPrefix = shellEvents
  .slice(0, firstFull)
  .filter((event) => event.kind === "shell-commit")
  .flatMap((event) => event.transfer?.frames.filter((frame) => frame.domain === "Inventory") ?? []);
const events = shellEvents.slice(firstFull);
// The window the capture was in at its first full delivery, and the one around each event.
type Window = "none" | "applying" | "installing";
const step = (window: Window, event: (typeof shellEvents)[number]): Window =>
  event.kind === "shell-lineage"
    ? event.applying
      ? "applying"
      : event.outcome?.kind === "commit"
        ? "installing"
        : "none"
    : window === "installing"
      ? "none"
      : window;
const initialWindow = shellEvents.slice(0, firstFull).reduce<Window>(step, "none");
const windows: Window[] = [];
events.reduce((window, event) => {
  windows.push(window);
  return step(window, event);
}, initialWindow);
const inWindow = (kind: string, outcome: (event: (typeof events)[number]) => string | undefined) =>
  events.findIndex(
    (event, i) => windows[i] === "applying" && event.kind === kind && outcome(event) === "refused",
  );
const windowAct = inWindow("shell-act", (event) => event.result?.kind);
const windowDispatch = inWindow("shell-dispatch", (event) => event.outcome?.kind);
const abort = events.findIndex(
  (event) => event.kind === "shell-lineage" && event.outcome?.kind === "abort",
);
const see = events.findIndex(
  (event) =>
    event.kind === "shell-act" &&
    event.act?.kind === "see" &&
    event.act.mark === "delivered" &&
    event.result?.kind === "committed",
);
const runsCommit = events.findLastIndex(
  (event, index) =>
    index < see &&
    event.kind === "shell-commit" &&
    event.transfer?.frames.some((frame) => frame.domain === "Runs"),
);
const runsFrame =
  events[runsCommit]?.transfer?.frames.findIndex((frame) => frame.domain === "Runs") ?? -1;
const placeAct = (kind: string, outcome: string) =>
  events.findIndex(
    (event) =>
      event.kind === "shell-act" && event.act?.kind === kind && event.result?.kind === outcome,
  );
const enrolled = placeAct("enroll-place", "place-saved");
const retargeted = placeAct("retarget-place", "place-saved");
const closed = placeAct("close-place", "place-closed");
if (
  runsFrame < 0 ||
  windowAct < 0 ||
  windowDispatch < 0 ||
  abort < 0 ||
  enrolled < 0 ||
  retargeted < 0 ||
  closed < 0
)
  throw Error(
    "Shell capture needs a refused act and dispatch inside a Save As window, an aborted window, committed enrollment, retarget and close, and a committed delivery mark",
  );
// The unchecked mutants flip a success to a refusal the code can give, but only inside a
// pending Save As: a model that accepts it anywhere is the P0-12 false green.
const act = events.findIndex(
  (event) => event.kind === "shell-act" && event.result?.kind === "committed",
);
const dispatch = events.findIndex(
  (event) => event.kind === "shell-dispatch" && event.outcome?.kind === "dispatched",
);
if (act < 0 || dispatch < 0)
  throw Error("Shell capture needs a committed shell-act and a dispatched shell-dispatch");
const index = events.findIndex((event) => event.kind === "shell-commit" && event.lineage?.length);
if (index < 0) throw Error("Shell capture did not reach the lineage commit");
const chain = (events[index]?.lineage?.length ?? 0) > 1;
const places =
  events[index]?.transfer?.frames.findIndex((frame) => frame.domain === "Places") ?? -1;
if (places < 0) throw Error("Lineage commit did not carry the moved Places");
const merged = events[index]?.lineage?.find((event) => event.kind === "save-as")?.toKey;
if (!merged) throw Error("Lineage commit carried no Save As");

const opening = events.findIndex((event) => event.kind === "shell-lineage" && event.applying);
const delta = events.findIndex(
  (event) => event.kind === "shell-delivery" && event.transfer?.kind === "delta",
);
const gap = "SkippedDelta == [Events EXCEPT ![" + (delta + 1) + "].transfer.sequence = @ + 1]";
const name = "TraceShellReadingsWitness";
const model = [
  "---- MODULE " + name + " ----",
  "EXTENDS TraceShellReadings",
  "Events == " + tla(events),
  "PriorInventory == <<" +
    inventoryPrefix.map((frame) => "NormalizeFrame(" + tla(frame) + ")").join(", ") +
    ">>",
  `BadAct == [Events EXCEPT ![${act + 1}].result = ("kind" :> "refused" @@ "reason" :> "stale-basis")]`,
  `BadDispatch == [Events EXCEPT ![${dispatch + 1}].outcome = ("kind" :> "refused" @@ "reason" :> "stale-basis")]`,
  "ExactInventory(i) == seen[i].Inventory.basis",
  "FirstDeliveryFloor(i) == seen[1].Inventory.basis",
  "FirstInventoryFloor(i) == InventoryPrefix[1].basis",
  "SplitLineage == [Events EXCEPT ![" +
    (index + 1) +
    "].transfer.frames[" +
    (places + 1) +
    "].outcome.value.fields = [k \\in {} |-> k]]",
  `InWindowAct == [Events EXCEPT ![${windowAct + 1}].result = ("kind" :> "committed" @@ "bases" :> Events[${windowAct + 1}].before)]`,
  `InWindowDispatch == [Events EXCEPT ![${windowDispatch + 1}].outcome = ("kind" :> "dispatched")]`,
  `AbortAsCommit == [Events EXCEPT ![${abort + 1}].outcome = ("kind" :> "commit")]`,
  `UnbumpedMerge == [Events EXCEPT ![${index + 1}].transfer.frames[${places + 1}].outcome.value.fields[${JSON.stringify(merged)}].revision = @ - 1]`,
  `OpenWindow == Append(Events, Events[${opening + 1}])`,
  "UnwrittenSee == [Events EXCEPT ![" +
    (runsCommit + 1) +
    "].transfer.frames[" +
    (runsFrame + 1) +
    "].outcome.value.delivered = [k \\in {} |-> k]]",
  `DeliveryMarksSeen == [Events EXCEPT ![${runsCommit + 1}].transfer.frames[${runsFrame + 1}].outcome.value.seen = Events[${runsCommit + 1}].transfer.frames[${runsFrame + 1}].outcome.value.delivered]`,
  `UnwrittenTabs == [Events EXCEPT ![${closed + 1}].act.prior.id = "another-place"]`,
  `StaleListAccepted == [Events EXCEPT ![${closed + 1}].act =
      ("kind" :> "replace-tabs" @@ "reads" :> ("Places" :> Events[${enrolled + 1}].before.Places) @@ "places" :> <<>>),
      ![${closed + 1}].result = ("kind" :> "committed" @@ "bases" :> @.bases)]`,
  ...(chain ? [`MissingIntermediate == [Events EXCEPT ![${index + 1}].lineage = Tail(@)]`] : []),
  ...(delta >= 0 ? [gap] : []),
  "====",
].join("\n");
const cfg = (trace: string) =>
  "INIT TraceInit\nNEXT TraceNext\nCONSTANT Trace <- " +
  trace +
  "\nCONSTANT InventoryPrefix <- PriorInventory\nCONSTANT JsonNull = JsonNull\nCONSTANT InitialWindow = " +
  JSON.stringify(initialWindow) +
  "\nINVARIANT TraceConforms\n";
const floorMutant = (floor: string) =>
  "\\* target: TraceConforms\n" + cfg("Events") + "CONSTANT InventoryLow <- " + floor + "\n";
const files = {
  [name + ".tla"]: model,
  [name + ".cfg"]: cfg("Events"),
  [name + "__Mutant_UncheckedAct.cfg"]: "\\* target: TraceConforms\n" + cfg("BadAct"),
  [name + "__Mutant_UncheckedDispatch.cfg"]: "\\* target: TraceConforms\n" + cfg("BadDispatch"),
  [name + "__Mutant_ExactInventory.cfg"]: floorMutant("ExactInventory"),
  // These mutants need a late subscriber and reads on both sides of an identity change.
  ...(process.argv.includes("--floor-mutants")
    ? {
        [name + "__Mutant_HighInventoryFloor.cfg"]: floorMutant("FirstDeliveryFloor"),
        [name + "__Mutant_LowInventoryFloor.cfg"]: floorMutant("FirstInventoryFloor"),
      }
    : {}),
  [name + "__Mutant_SplitLineage.cfg"]: "\\* target: TraceConforms\n" + cfg("SplitLineage"),
  // A refused act or dispatch inside a Save As window, an abort read as a commit, an unbumped
  // merge, a tab write the committed Places do not hold, and a window left open at the end.
  ...Object.fromEntries(
    [
      "InWindowAct",
      "InWindowDispatch",
      "AbortAsCommit",
      "UnbumpedMerge",
      "UnwrittenTabs",
      "StaleListAccepted",
      "UnwrittenSee",
      "DeliveryMarksSeen",
      "OpenWindow",
    ].map((mutant) => [
      name + "__Mutant_" + mutant + ".cfg",
      "\\* target: TraceConforms\n" + cfg(mutant),
    ]),
  ),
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
