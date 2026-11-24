import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

// Replays the PE_WORK_TRACE capture that route-document-store.test.ts,
// journal-recovery-continuation.test.ts and work-lifetime.test.ts append (one JSON event per line)
// against TraceWorkCommit. Shell lineage windows and shell commits stay in, for ShellFollowsStore.
function tla(value: unknown): string {
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "<<" + value.map(tla).join(", ") + ">>";
  if (typeof value !== "object" || value === null) throw Error("Work trace is not JSON");
  const fields = Object.entries(value).map(([key, field]) => key + " |-> " + tla(field));
  return "[" + fields.join(", ") + "]";
}

const input = process.argv[2];
if (!input || !process.env.PE_TLA_LOG) throw Error("Provide a capture and set PE_TLA_LOG");
const event = z.union([
  z.object({
    kind: z.literal("work-move"),
    phase: z.enum(["commit", "replay", "drained"]),
    routes: z.array(z.string()).optional(),
    route: z.string().optional(),
  }),
  z.object({ kind: z.literal("shell-lineage"), applying: z.literal(true) }),
  z.object({
    kind: z.literal("shell-lineage"),
    applying: z.literal(false),
    outcome: z.object({ kind: z.enum(["commit", "abort"]) }),
  }),
  // A shell commit's frames are TraceShellReadings' business; here only its order counts.
  z.object({ kind: z.literal("shell-commit") }),
  z.object({ kind: z.literal("capture") }),
  z.object({
    kind: z.literal("work-retire"),
    via: z.enum(["attempt", "recovery"]),
    paths: z.number(),
    retired: z.number(),
  }),
]);
const events = readFileSync(input, "utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line))
  .filter((row) =>
    ["capture", "work-move", "work-retire", "shell-lineage", "shell-commit"].includes(row.kind),
  )
  .map((row) => {
    const { source: _source, ...rest } = row;
    return event.parse(
      rest.kind === "shell-commit"
        ? { kind: rest.kind }
        : rest.kind === "shell-lineage" && !rest.applying
          ? { ...rest, outcome: { kind: rest.outcome.kind } }
          : rest,
    );
  });
const at = (test: (e: (typeof events)[number], i: number) => boolean, what: string) => {
  const index = events.findIndex(test);
  if (index < 0) throw Error(`Work capture has no ${what}`);
  return index + 1;
};
const commit = at((e) => e.kind === "work-move" && e.phase === "commit", "commit");
const replay = at((e) => e.kind === "work-move" && e.phase === "replay", "replay");
const drained = at((e) => e.kind === "work-move" && e.phase === "drained", "drained record");
const recovery = at((e) => e.kind === "work-retire" && e.via === "recovery", "recovery retirement");
at((e) => e.kind === "work-retire" && e.via === "attempt", "attempt retirement");
// The first lineage window that moves Work, and the shell commit its install makes after it.
const opened = at((e, i) => {
  if (e.kind !== "shell-lineage" || !e.applying) return false;
  const close = events.findIndex((c, j) => j > i && c.kind === "shell-lineage" && !c.applying);
  return events
    .slice(i + 1, close < 0 ? undefined : close)
    .some((m) => m.kind === "work-move" && m.phase === "commit");
}, "lineage window that moves Work");
const installed = at(
  (e, i) => i >= opened && e.kind === "shell-commit",
  "shell commit after a Work-moving window",
);
// The last replay before the first drain, so dropping it leaves a route unmoved.
const lastReplay = events.slice(0, drained - 1).findLastIndex((e) => e.phase === "replay") + 1;

const name = "TraceWorkCommitWitness";
const without = (i: number) =>
  `SubSeq(Events, 1, ${i - 1}) \\o SubSeq(Events, ${i + 1}, Len(Events))`;
const mutants: Record<string, string> = {
  // A drain with one route never moved: a split Save As.
  DropReplay: without(lastReplay),
  // A replay of a route the record does not name.
  PhantomReplay: `[Events EXCEPT ![${replay}].route = "phantom"]`,
  // A second record committed over a pending one.
  SecondCommit: `SubSeq(Events, 1, ${commit}) \\o <<Events[${commit}]>> \\o SubSeq(Events, ${commit + 1}, Len(Events))`,
  // A committed record that never drains.
  NoDrain: without(drained),
  // A recovery that retires more than it asked.
  OverRetire: `[Events EXCEPT ![${recovery}].retired = @ + Events[${recovery}].paths]`,
  // The shell publishes the successor before the store moved Work (ShellFollowsStore).
  ShellFirst: `SubSeq(Events, 1, ${opened}) \\o <<Events[${installed}]>> \\o SubSeq(Events, ${opened + 1}, ${installed - 1}) \\o SubSeq(Events, ${installed + 1}, Len(Events))`,
};
// The probe's two: a window closed and published before its store moved, and one left open.
const closed = at((e, i) => i >= opened && e.kind === "shell-lineage" && !e.applying, "close");
const early = events.filter((_, i) => i !== closed - 1 && i !== installed - 1);
early.splice(
  opened,
  0,
  ...events.slice(closed - 1, closed),
  ...events.slice(installed - 1, installed),
);
mutants.CloseAndPublishBeforeStore = tla(early);
mutants.LeaveWorkWindowOpen = tla([...events, ...events.slice(opened - 1, opened)]);
const model = [
  "---- MODULE " + name + " ----",
  "EXTENDS TraceWorkCommit",
  "Events == " + tla(events),
  ...Object.entries(mutants).map(([mutant, body]) => `${mutant} == ${body}`),
  "====",
].join("\n");
const cfg = (trace: string) =>
  "INIT Init\nNEXT Next\nCONSTANT Trace <- " + trace + "\nINVARIANT TraceConforms\n";
const files = {
  [name + ".tla"]: model,
  [name + ".cfg"]: cfg("Events"),
  ...Object.fromEntries(
    Object.keys(mutants).map((mutant) => [
      name + "__Mutant_" + mutant + ".cfg",
      "\\* target: TraceConforms\n" + cfg(mutant),
    ]),
  ),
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
    { stdio: "inherit" },
  );
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  for (const path of written) unlinkSync(path);
}
