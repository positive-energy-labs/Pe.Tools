// Run from ts/: node tools/kernel-tla/models/KernelBasisRatchetReplay.ts <capture.json> [...]
import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const source = z.number();
const reading = z.object({
  basis: z.object({ incarnation: z.number(), epoch: z.number(), rev: z.number() }),
  kind: z.enum(["success", "failure"]),
});
const terminal = z.enum(["resolve", "reject", "throw", "timeout", "retire"]);
const captureSchema = z.array(
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("basis"), source, incoming: reading, current: reading }),
    z.object({
      kind: z.literal("obligation"),
      source,
      signal: z
        .union([terminal, z.enum(["open", "opened", "waiting"])])
        .transform((signal) => (signal === "opened" ? "open" : signal)),
      terminal: z.union([terminal, z.literal("pending")]),
      emitted: z.boolean(),
    }),
    z.object({
      kind: z.literal("set-aside"),
      source,
      attempt: z.number(),
      retained: z.number(),
      wrote: z.boolean(),
    }),
    z.object({
      kind: z.literal("notices"),
      source,
      recorded: z.boolean(),
      retained: z.number().nullable(),
      expose: z.boolean(),
      count: z.number(),
      shown: z.number().nullable(),
    }),
  ]),
);

type TlaValue =
  | boolean
  | number
  | string
  | null
  | readonly TlaValue[]
  | {
      readonly [key: string]: TlaValue;
    };

function tla(value: TlaValue): string {
  if (value === null) return "0";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (Array.isArray(value)) return `<<${value.map(tla).join(", ")}>>`;
  if (typeof value === "object")
    return `[${Object.entries(value)
      .map(([key, field]) => `${key} |-> ${tla(field)}`)
      .join(", ")}]`;
  return JSON.stringify(value);
}

function capture(paths: readonly string[]) {
  let ids = 0;
  return paths.flatMap((path) => {
    const sources = new Map<number, number>();
    const events = captureSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return events.map((event) => {
      const source = sources.get(event.source) ?? ++ids;
      sources.set(event.source, source);
      return { ...event, source };
    });
  });
}

const paths = process.argv.slice(2);
if (!paths.length || !process.env.PE_TLA_LOG)
  throw Error("Provide at least one test capture and set PE_TLA_LOG");
const events = capture(paths);
const stale = events.findIndex(
  (event) =>
    event.kind === "basis" &&
    JSON.stringify(event.incoming.basis) !== JSON.stringify(event.current.basis),
);
const late = events.findIndex(
  (event) =>
    event.kind === "obligation" &&
    !event.emitted &&
    (event.signal === "resolve" || event.signal === "reject"),
);
const notice = events.findIndex(
  (event) => event.kind === "notices" && event.recorded && event.count === 1,
);
if (stale < 0 || late < 0 || notice < 0)
  throw Error(
    "Capture must reach stale delivery, late settlement, and an exposed set-aside record",
  );

const model = "KernelBasisRatchetReplayWitness";
const models = dirname(fileURLToPath(import.meta.url));
const config = (events: string) =>
  `INIT Init\nNEXT Next\nCONSTANT Events <- ${events}\nINVARIANT TraceConforms\n`;
const files = {
  [`${model}.tla`]: `---- MODULE ${model} ----
EXTENDS KernelBasisRatchetReplay
Trace == <<\n  ${events.map(tla).join(",\n  ")}\n>>
AcceptStale == [Trace EXCEPT ![${stale + 1}].current = Trace[${stale + 1}].incoming]
DoubleEmit == [Trace EXCEPT ![${late + 1}].emitted = TRUE]
CacheNotice == [Trace EXCEPT ![${notice + 1}].shown = 0, ![${notice + 1}].count = 0]
====
`,
  [`${model}.cfg`]: config("Trace"),
  ...Object.fromEntries(
    ["AcceptStale", "DoubleEmit", "CacheNotice"].map((drift) => [
      `${model}__Mutant_${drift}.cfg`,
      `\\* target: TraceConforms\n${config(drift)}`,
    ]),
  ),
};

const written: string[] = [];
try {
  for (const [file, contents] of Object.entries(files)) {
    const path = join(models, file);
    writeFileSync(path, contents, { flag: "wx" });
    written.push(path);
  }
  const run = spawnSync("pnpm", ["tla", "check", model, "--mutants"], {
    cwd: join(models, "../../.."),
    stdio: "inherit",
  });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  for (const path of written) unlinkSync(path);
}
