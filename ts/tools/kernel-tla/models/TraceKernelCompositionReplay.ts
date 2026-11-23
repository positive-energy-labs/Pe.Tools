import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const path = process.argv[2];
if (!path || !process.env.PE_TLA_LOG) throw Error("Provide a frame capture and set PE_TLA_LOG");
const minted = { id: z.int().positive(), version: z.int().positive() };
const capture = z.array(
  z
    .discriminatedUnion("action", [
      z.object({ action: z.literal("publish"), ...minted }),
      z.object({ action: z.literal("receipt"), ...minted }),
      z.object({ action: z.literal("dispatch"), ...minted, accepted: z.boolean() }),
      z.object({ action: z.literal("undo"), id: minted.id, accepted: z.boolean() }),
    ])
    .and(z.object({ kind: z.literal("kernel-frame"), source: z.int().positive() })),
);
const events = capture.parse(JSON.parse(readFileSync(path, "utf8")));
if (new Set(events.map((event) => event.source)).size !== 1)
  throw Error("A witness follows one shell kernel");
const stale = events.findIndex((event) => event.action === "dispatch" && !event.accepted);
const lastUndo = events.findLastIndex((event) => event.action === "undo" && !event.accepted);
if (stale < 0 || lastUndo < 0 || !events.some((event) => event.action === "undo" && event.accepted))
  throw Error("The capture must include a refused frame and both undo outcomes");

const witness = "TraceKernelCompositionWitness";
const encode = (event: (typeof events)[number]) =>
  "[action |-> " +
  JSON.stringify(event.action) +
  ", id |-> " +
  event.id +
  ", version |-> " +
  ("version" in event ? event.version : 0) +
  ", accepted |-> " +
  ("accepted" in event && event.accepted ? "TRUE" : "FALSE") +
  "]";
const config = (trace: string) =>
  "INIT TraceInit\nNEXT TraceNext\nCONSTANT Trace <- " + trace + "\nINVARIANT TraceConforms\n";
const outputs = {
  [witness + ".tla"]: [
    "---- MODULE " + witness + " ----",
    "EXTENDS TraceKernelComposition",
    "Events == <<" + events.map(encode).join(",\n           ") + ">>",
    "AcceptedStale == [Events EXCEPT ![" + (stale + 1) + "].accepted = TRUE]",
    "AcceptedExpiredUndo == [Events EXCEPT ![" + (lastUndo + 1) + "].accepted = TRUE]",
    "====",
  ].join("\n"),
  [witness + ".cfg"]: config("Events"),
  [witness + "__Mutant_AcceptedStale.cfg"]: "\\* target: TraceConforms\n" + config("AcceptedStale"),
  [witness + "__Mutant_AcceptedExpiredUndo.cfg"]:
    "\\* target: TraceConforms\n" + config("AcceptedExpiredUndo"),
};
const written: string[] = [];
try {
  for (const [name, content] of Object.entries(outputs)) {
    const path = resolve(import.meta.dirname, name);
    writeFileSync(path, content, { flag: "wx" });
    written.push(path);
  }
  const run = spawnSync(
    process.execPath,
    ["tools/kernel-tla/run-tlc.ts", "check", witness, "--mutants"],
    { stdio: "inherit" },
  );
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  for (const path of written) unlinkSync(path);
}
