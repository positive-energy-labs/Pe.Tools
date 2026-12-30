import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runReceiptBodySchema } from "@pe/host-contracts/agent";
import { isAnyOperationKey } from "@pe/product-catalog/operations";
import { z } from "zod";

const HELP = `field.ts [--queries [--to <YYYY-MM-DD>] | --write]

The Used rung: what coworkers' Pea actually reached for, counted from PostHog and joined to the asks.
An agent holds PostHog through its MCP tool, so this command never calls PostHog itself.

  1. field.ts --queries     fills eval/pea/field/*.sql into .artifacts/field/*.sql for the 30 and 90
                            days before --to (default: today, UTC midnight).
  2. Run each .artifacts/field/<name>.sql with execute-sql and truncate: false. Save what came back,
     the JSON or its results table, beside it as <name>.txt. reports and giveups are for you to read;
     the other four feed the snapshot.
  3. Turn give-ups into asks (below). Do it before step 4: the snapshot's date marks them as read.
  4. field.ts --write       writes eval/pea/field.json. The same --to gives the same file, apart from
                            "queried".

The give-up loop. reports holds Pea's own pe_feedback since the last snapshot; giveups holds the turns
whose last failed operation had no success after it. Cluster them by what the person was trying to get
done. For each cluster no ask covers (asks.ts --json), add one ask to the family that owns it: a report
describes tooling, so write what the coworker would have typed to hit it. Mark it
"from": "field feedback <YYYY-MM>". Report text stays in .artifacts; it can describe a client's model.

Whose use counts (installs.sql): an install seen on 3 or more days that has used Pea, and has never run
a development or prerelease build, a CI or Windows Sandbox account, or a demo account. Release checks
live for minutes, so the 3 days drop those from before accounts were sent. A developer's second PC on
release builds would still count.

Reading eval/pea/field.json
  calls      one per request. A family counts every door its asks name, so an operation named by two
             families is in both and families do not add up. A tool and the operation it runs are two.
             An operation counts from its settled action, or from pe_read. One that pe_do refused before
             it became an action is in refusals; a read run through pe_do is only its tool. A key a
             person named (a Pod, a Revit command) is its kind alone, such as "revit:".
  ownCalls   the part that came through doors no other family names. A family with calls and no ownCalls
             was reached only through a shared door such as scripting.execute, which proves nothing about it.
  failed     did not succeed and was not cancelled (failed.sql). Builds to 0.7.33 logged a successful
             read as "incomplete" with no action; those count as succeeded.
  silent     families with a door telemetry can name, and no call. Not proof of no use.
  blind      families where telemetry can name no door. Shell and T3 doors are never exported. Routes,
             skills and actions that are not C# operations count only once a build names capabilities
             (coverage: "$mcp_tool_call naming its capability"); until then they are blind.
  unasked    what Pea called that no ask names; retired is the same for keys the catalog dropped.
  refusals   by closed code, from any caller. fromPea is the part Pea was refused, and next is the next
             door the newest build named. Builds to 0.7.36 did not say who was refused.
  uncoded    failed Pea operations that carried no refusal code.
  finds      turns with a pe_find: withoutDo had no pe_do or pe_read after the first one, and
             withoutAnything had no other Pea tool or operation either. Shell work is not seen.
  gaveUp     turns with a failed operation (failed), and those with no success after it (turns).
  coverage   per signal, the installs that sent it and when it was last seen.
`;

const ROOT = resolve(import.meta.dirname, "../../../..");
const SOURCE = resolve(ROOT, "eval/pea/field");
const SNAPSHOT = resolve(ROOT, "eval/pea/field.json");
const RUN = resolve(ROOT, ".artifacts/field");
const FED = ["calls", "refusals", "turns", "coverage"] as const;
const READ = ["reports", "giveups"] as const;

const day = (date: Date) => date.toISOString().slice(0, 10);
const before = (to: string, days: number) => day(new Date(Date.parse(to) - days * 86_400_000));
const sql = (name: string) => readFileSync(resolve(SOURCE, `${name}.sql`), "utf8").trim();

function writeQueries(to: string) {
  const last = existsSync(SNAPSHOT)
    ? z.object({ to: z.iso.date() }).parse(JSON.parse(readFileSync(SNAPSHOT, "utf8"))).to
    : before(to, 90);
  rmSync(RUN, { recursive: true, force: true });
  mkdirSync(RUN, { recursive: true });
  writeFileSync(resolve(RUN, "to.json"), JSON.stringify({ to }));
  for (const name of [...FED, ...READ]) {
    const query = sql(name)
      .replaceAll("{installs}", sql("installs"))
      .replaceAll("{failed}", sql("failed"))
      .replaceAll("{since}", last)
      .replaceAll("{to}", to);
    writeFileSync(resolve(RUN, `${name}.sql`), `${query}\n`);
    console.log(resolve(RUN, `${name}.sql`));
  }
  console.log(
    `\nRun each with PostHog's execute-sql (truncate: false), save each result beside it as <name>.txt, read reports and giveups (since ${last}) for new asks, then: field.ts --write`,
  );
}

const count = z.coerce.number().int().nonnegative();
const who = z.string().transform((text) => z.array(z.number()).parse(JSON.parse(text)));
const rowSchemas = {
  calls: z.object({
    door: z.string(),
    calls_30: count,
    failed_30: count,
    who_30: who,
    calls_90: count,
    failed_90: count,
    who_90: who,
  }),
  refusals: z.object({
    code: z.string(),
    count_30: count,
    installs_30: count,
    count_90: count,
    installs_90: count,
    pea_30: count,
    pea_90: count,
    next: z.string(),
  }),
  turns: z.object({
    days: count,
    find_turns: count,
    without_do: count,
    without_anything: count,
    find_installs: count,
    failed_turns: count,
    gave_up: count,
    gave_up_installs: count,
  }),
  coverage: z.object({
    signal: z.string(),
    events_30: count,
    installs_30: count,
    installs_7: count,
    events_90: count,
    installs_90: count,
    with_turn_90: count,
    last_day: z.iso.date(),
    last_build: z.string(),
  }),
};

function readRows<K extends keyof typeof rowSchemas>(name: K) {
  const file = resolve(RUN, `${name}.txt`);
  if (!existsSync(file))
    throw new Error(`${file} is missing. Run ${name}.sql in PostHog and save the result there.`);
  const saved = readFileSync(file, "utf8").trim();
  const table = saved.startsWith("{")
    ? z.object({ results: z.string() }).parse(JSON.parse(saved)).results
    : saved;
  const [head = "", ...lines] = table.trim().split("\n");
  const columns = head.split("|");
  const rows = z
    .array(rowSchemas[name])
    .safeParse(
      lines.map((line) =>
        Object.fromEntries(line.split("|").map((cell, at) => [columns[at] ?? `extra ${at}`, cell])),
      ),
    );
  if (!rows.success)
    throw new Error(`${file} is not the result of ${name}.sql:\n${z.prettifyError(rows.error)}`);
  return rows.data as z.infer<(typeof rowSchemas)[K]>[];
}

const asks = (flag: string) =>
  execFileSync(process.execPath, [resolve(import.meta.dirname, "asks.ts"), flag], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

function snapshot(to: string) {
  const [calls, refusals, turns, coverage] = [
    readRows("calls"),
    readRows("refusals"),
    readRows("turns"),
    readRows("coverage"),
  ];
  const askDoors = z
    .array(z.object({ family: z.string(), doors: z.array(z.string()) }))
    .parse(JSON.parse(asks("--json")));
  const catalog = new Set(
    asks("--doors")
      .split("\n")
      .map((line) => line.split("\t")[0]),
  );
  const families = new Map<string, Set<string>>();
  for (const { family, doors } of askDoors)
    families.set(family, new Set([...(families.get(family) ?? []), ...doors]));
  const asked = new Set(askDoors.flatMap(({ doors }) => doors));
  const owners = (door: string) => [...families.values()].filter((doors) => doors.has(door)).length;
  const named = coverage.some(({ signal }) => signal === "$mcp_tool_call naming its capability");
  const visible = (door: string) =>
    door.startsWith("tool:") ||
    /^(?:cs|ts|run|revit-api):/.test(door) ||
    (door.startsWith("op:") && isAnyOperationKey(door.slice(3))) ||
    (named && /^(op|route|skill):/.test(door));

  const window = (days: 30 | 90) => {
    const used = calls
      .map((row) => ({
        door: row.door,
        calls: row[`calls_${days}`],
        failed: row[`failed_${days}`],
        who: row[`who_${days}`],
      }))
      .filter((row) => row.calls > 0);
    const perFamily = [...families].map(([family, doors]) => {
      const rows = used.filter(({ door }) => doors.has(door));
      return {
        family,
        seen: [...doors].some(visible),
        calls: rows.reduce((sum, row) => sum + row.calls, 0),
        ownCalls: rows
          .filter(({ door }) => owners(door) === 1)
          .reduce((sum, row) => sum + row.calls, 0),
        failed: rows.reduce((sum, row) => sum + row.failed, 0),
        installs: new Set(rows.flatMap((row) => row.who)).size,
      };
    });
    const unnamed = (known: boolean) =>
      Object.fromEntries(
        used
          .filter(({ door }) => !asked.has(door) && catalog.has(door) === known)
          .map(({ door, calls, failed, who }) => [door, { calls, failed, installs: who.length }]),
      );
    const codes = refusals
      .map((row) => ({
        code: row.code,
        count: row[`count_${days}`],
        installs: row[`installs_${days}`],
        fromPea: row[`pea_${days}`],
        ...(row.next && { next: row.next }),
      }))
      .filter((row) => row.count > 0);
    const uncoded = ["none", "action.failed", "host.failed"];
    const turn = turns.find((row) => row.days === days);
    const missing = "no turn in the window carried a turn_id";
    return {
      from: before(to, days),
      installs: new Set(used.flatMap((row) => row.who)).size,
      families: Object.fromEntries(
        perFamily
          .filter((row) => row.calls > 0)
          .map(({ family, seen: _, ...counts }) => [family, counts]),
      ),
      silent: perFamily.filter((row) => !row.calls && row.seen).map((row) => row.family),
      blind: perFamily.filter((row) => !row.seen).map((row) => row.family),
      unasked: unnamed(true),
      retired: unnamed(false),
      refusals: Object.fromEntries(
        codes
          .filter(({ code }) => !uncoded.includes(code))
          .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
          .map(({ code, ...row }) => [code, row]),
      ),
      uncoded: codes
        .filter(({ code }) => uncoded.includes(code))
        .reduce((sum, row) => sum + row.count, 0),
      finds: turn?.find_turns
        ? {
            turns: turn.find_turns,
            withoutDo: turn.without_do,
            withoutAnything: turn.without_anything,
            installs: turn.find_installs,
          }
        : { turns: null, reason: missing },
      gaveUp: turn?.failed_turns
        ? { failed: turn.failed_turns, turns: turn.gave_up, installs: turn.gave_up_installs }
        : { turns: null, reason: missing },
    };
  };
  return {
    queried: day(new Date()),
    to,
    days30: window(30),
    days90: window(90),
    coverage: Object.fromEntries(
      coverage.map((row) => [
        row.signal,
        {
          events: row.events_90,
          withTurn: row.with_turn_90,
          installs: row.installs_90,
          installsLast30: row.installs_30,
          installsLast7: row.installs_7,
          lastDay: row.last_day,
          lastBuild: row.last_build,
        },
      ]),
    ),
  };
}

type RunReceiptBody = z.infer<typeof runReceiptBodySchema>;
export type RunFieldRecord = {
  readonly installId: string;
  readonly at: string;
  readonly run: RunReceiptBody;
};

export function readRunTelemetryFromDb(dbPath: string): RunFieldRecord[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT payload_json FROM host_fact WHERE kind='receipt' AND json_extract(payload_json,'$.body.kind')='run'",
      )
      .all() as { payload_json: string }[];
    return rows.flatMap(({ payload_json }) => {
      const p = JSON.parse(payload_json) as {
        at?: string;
        stamp?: { installId?: string } | null;
        body?: unknown;
      };
      const body = runReceiptBodySchema.safeParse(p.body);
      return body.success && typeof p.at === "string"
        ? [{ installId: p.stamp?.installId ?? "local", at: p.at, run: body.data }]
        : [];
    });
  } finally {
    db.close();
  }
}

export function summarizeRunTelemetry(
  records: readonly RunFieldRecord[],
  askDoors: readonly { family: string; doors: readonly string[] }[],
  to: string,
) {
  const fams = new Map<string, Set<string>>();
  for (const { family, doors } of askDoors)
    fams.set(family, new Set([...(fams.get(family) ?? []), ...doors]));
  const owners = (d: string) => [...fams.values()].filter((s) => s.has(d)).length;
  const endMs = Date.parse(`${to}T23:59:59.999Z`);
  const rank = { hidden: 0, experimental: 1, stable: 2 } as const;
  const count = (xs: Iterable<string>) =>
    [...xs].reduce<Record<string, number>>((o, x) => ((o[x] = (o[x] ?? 0) + 1), o), {});
  const win = (days: 30 | 90) => {
    const startMs = Date.parse(`${before(to, days)}T00:00:00.000Z`);
    const rows = records.filter((r) => Date.parse(r.at) >= startMs && Date.parse(r.at) <= endMs);
    const seenFam = new Map<
      string,
      { installId: string; family: string; failed: boolean; own: boolean }
    >();
    const seenRaw = new Map<string, { installId: string; symbol: string }>();
    const tiers = new Map<string, RunReceiptBody["effectiveTier"]>();
    const fails = new Map<string, string>();
    for (const { installId, run } of rows) {
      const rk = `${installId}\0${run.rootRunId}`;
      const pt = tiers.get(rk);
      if (!pt || rank[run.effectiveTier] < rank[pt]) tiers.set(rk, run.effectiveTier);
      if (run.failureClass) fails.set(rk, run.failureClass);
      const doors = [
        ...(run.member ? [run.member] : []),
        ...run.referencedSymbols,
        ...run.imports.map((s) => `ts:${s}`),
        ...run.invokedCalls.map((c) => `run:${c}`),
        `run:${run.language}`,
      ];
      const bad = run.verdict !== "ok" && run.verdict !== "cancelled";
      for (const [family, set] of fams) {
        const hit = doors.filter((d) => set.has(d));
        if (!hit.length) continue;
        const cur = seenFam.get(`${rk}\0${family}`);
        seenFam.set(`${rk}\0${family}`, {
          installId,
          family,
          failed: (cur?.failed ?? false) || bad,
          own: (cur?.own ?? false) || hit.some((d) => owners(d) === 1),
        });
      }
      for (const symbol of run.rawRevit) seenRaw.set(`${rk}\0${symbol}`, { installId, symbol });
    }
    const families = Object.fromEntries(
      [...new Set([...seenFam.values()].map((x) => x.family))].sort().map((family) => {
        const xs = [...seenFam.values()].filter((x) => x.family === family);
        return [
          family,
          {
            calls: xs.length,
            ownCalls: xs.filter((x) => x.own).length,
            failed: xs.filter((x) => x.failed).length,
            installs: new Set(xs.map((x) => x.installId)).size,
          },
        ];
      }),
    );
    const rawRevit = Object.fromEntries(
      [...new Set([...seenRaw.values()].map((x) => x.symbol))].sort().map((symbol) => {
        const xs = [...seenRaw.values()].filter((x) => x.symbol === symbol);
        return [symbol, { runs: xs.length, installs: new Set(xs.map((x) => x.installId)).size }];
      }),
    );
    return {
      from: before(to, days),
      installs: new Set(rows.map((r) => r.installId)).size,
      runs: tiers.size,
      families,
      rawRevit,
      tiers: count(tiers.values()),
      failures: count(fails.values()),
    };
  };
  return { queried: day(new Date()), to, days30: win(30), days90: win(90) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--to");
  const to = () => z.iso.date().parse(at < 0 ? day(new Date()) : args[at + 1]);
  if (args[0] === "--queries") writeQueries(to());
  else if (args[0] === "--write") {
    const saved = z
      .object({ to: z.iso.date() })
      .parse(JSON.parse(readFileSync(resolve(RUN, "to.json"), "utf8")));
    writeFileSync(SNAPSHOT, `${JSON.stringify(snapshot(saved.to), null, 2)}\n`);
    console.log(SNAPSHOT);
  } else console.log(HELP);
}
