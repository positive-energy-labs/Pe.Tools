import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { everyRefusalCode, walls } from "@pe/host-contracts/agent/walls";
import { z } from "zod";

const HELP = `asks-page.ts [--out <file.html>]

Writes the scorecard: one row per family, one column per rung, each cell the share of that family's asks
that pass, with the commit and date a dated rung was last proven. Everything on it is derived:
  built, told, found   from asks.ts --json, computed now
  opens                from each ask's opens stamp (the last pass of its drive)
  gets there           from the newest eval/pea/runs/*.json that ran the ask
  walls                from the refusal table, computed now
  used                 from eval/pea/field.json: calls in 30 days through doors only this family names
Default output: .artifacts/pea/scorecard.html
`;

const ROOT = resolve(import.meta.dirname, "../../../..");
const HOME = resolve(ROOT, "eval/pea");

const askSchema = z.object({
  id: z.string(),
  family: z.string(),
  words: z.string(),
  state: z.string(),
  broken: z.boolean().optional(),
  doors: z.array(z.string()),
  drive: z.string().optional(),
  opens: z.object({ commit: z.string(), date: z.string() }).optional(),
  built: z.boolean(),
  told: z.boolean(),
  found: z.boolean().nullable(),
});
const runsSchema = z.object({
  commit: z.string(),
  date: z.string(),
  model: z.string(),
  asks: z.record(z.string(), z.object({ runs: z.array(z.object({ pass: z.boolean() })) })),
});
const fieldSchema = z.object({
  to: z.string(),
  days30: z.object({
    from: z.string(),
    installs: z.number(),
    families: z.record(z.string(), z.object({ calls: z.number(), ownCalls: z.number() })),
    blind: z.array(z.string()),
  }),
});
type Ask = z.infer<typeof askSchema>;
type Cell = { pass: number; of: number; note?: string };

const git = (...args: string[]) =>
  execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8" }).trim();
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const esc = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const asks = z.array(askSchema).parse(
  JSON.parse(
    execFileSync(process.execPath, [resolve(import.meta.dirname, "asks.ts"), "--json"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  ),
);
const titles = new Map(
  readdirSync(resolve(HOME, "asks"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const file = z
        .object({ title: z.string(), after: z.string() })
        .parse(json(resolve(HOME, "asks", name)));
      return [name.replace(/\.json$/, ""), file] as const;
    }),
);
const runFiles = existsSync(resolve(HOME, "runs"))
  ? readdirSync(resolve(HOME, "runs"))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => runsSchema.parse(json(resolve(HOME, "runs", name))))
  : [];
const newestRun = (id: string) => runFiles.findLast((run) => run.asks[id]);
const field = existsSync(resolve(HOME, "field.json"))
  ? fieldSchema.parse(json(resolve(HOME, "field.json")))
  : undefined;

const share = (rows: readonly Ask[], pass: (ask: Ask) => boolean | null | undefined): Cell => {
  const scored = rows.map(pass).filter((value) => value !== null && value !== undefined);
  return { pass: scored.filter(Boolean).length, of: scored.length };
};
const oldest = (stamps: readonly { commit: string; date: string }[]) => {
  const first = stamps.toSorted((a, b) => a.date.localeCompare(b.date))[0];
  return first && `${first.date} ${first.commit.slice(0, 7)}`;
};
function gets(rows: readonly Ask[]): Cell {
  const ran = rows.flatMap((ask) => {
    const run = newestRun(ask.id);
    return run ? [{ run, runs: run.asks[ask.id]!.runs }] : [];
  });
  const trials = ran.flatMap(({ runs }) => runs);
  return {
    pass: trials.filter(({ pass }) => pass).length,
    of: trials.length,
    note: oldest(ran.map(({ run }) => run)),
  };
}
function rungs(rows: readonly Ask[]): Cell[] {
  return [
    share(rows, (ask) => ask.built),
    share(rows, (ask) => ask.told),
    share(rows, (ask) => ask.found),
    {
      ...share(rows, (ask) => (ask.drive ? ask.opens !== undefined : null)),
      note: oldest(rows.flatMap((ask) => (ask.opens ? [ask.opens] : []))),
    },
    gets(rows.filter((ask) => !ask.broken)),
    gets(rows.filter((ask) => ask.broken)),
  ];
}
function used(family: string): string {
  if (!field) return `<td class="c none"><b>–</b></td>`;
  if (field.days30.blind.includes(family)) return `<td class="c none"><b>–</b><i>not seen</i></td>`;
  const row = field.days30.families[family] ?? { calls: 0, ownCalls: 0 };
  return `<td class="c ${row.ownCalls ? "all" : "zero"}"><b>${row.ownCalls}</b><i>+${row.calls - row.ownCalls} shared</i></td>`;
}

const cell = ({ pass, of, note }: Cell) => {
  const tone = !of ? "none" : pass === of ? "all" : pass ? "some" : "zero";
  return `<td class="c ${tone}"><b>${of ? `${pass}/${of}` : "–"}</b>${
    of
      ? `<span class="bar"><span style="width:${Math.round((100 * pass) / of)}%"></span></span>`
      : ""
  }${note && of ? `<i>${esc(note)}</i>` : ""}</td>`;
};
const mark = (value: boolean | null | undefined) =>
  value === null || value === undefined ? "–" : value ? "yes" : "no";
const askRow = (ask: Ask) => {
  const run = newestRun(ask.id)?.asks[ask.id]?.runs;
  return `<li><q>${esc(ask.words)}</q><span>${esc(ask.state)}${ask.broken ? " · broken state" : ""}</span><span>${
    ask.doors.length ? ask.doors.map(esc).join(", ") : "no door yet"
  }</span><span>told ${mark(ask.told)} · found ${mark(ask.found)} · opens ${mark(
    ask.drive ? ask.opens !== undefined : null,
  )} · Pea ${run ? `${run.filter(({ pass }) => pass).length}/${run.length}` : "–"}</span></li>`;
};

const families = [...titles.keys()].sort();
const heads = ["Built", "Told", "Found", "Opens", "Pea gets there", "from a broken state", "Used"];
const body = families
  .map((family) => {
    const rows = asks.filter((ask) => ask.family === family);
    const { title, after } = titles.get(family)!;
    return `<tr><td class="f"><details><summary><b>${esc(title)}</b><i>${esc(after)} · ${rows.length} asks</i></summary><ul>${rows
      .map(askRow)
      .join("")}</ul></details></td>${rungs(rows).map(cell).join("")}${used(family)}</tr>`;
  })
  .join("\n");
const stranded = everyRefusalCode.filter((code) => walls[code] === null).length;
const commit = git("rev-parse", "--short=10", "HEAD");
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>What Pea knows</title>
<style>
:root{color-scheme:light dark}
body{margin:0;padding:16px;font:14px/1.4 var(--font-sans,system-ui,sans-serif);color:var(--foreground,CanvasText);background:var(--background,Canvas)}
h1{font-size:18px;margin:0 0 2px}
p{margin:0 0 12px;color:var(--muted-foreground,GrayText);font-size:12px}
.w{overflow-x:auto}
table{border-collapse:collapse;width:100%;min-width:660px}
th{font-size:11px;font-weight:600;color:var(--muted-foreground,GrayText);text-align:center;vertical-align:bottom;padding:4px 4px 8px;width:68px}
th:first-child{text-align:left;width:auto}
td{border-top:1px solid var(--border,color-mix(in srgb,CanvasText 15%,transparent));padding:8px 4px;vertical-align:top}
td.c{text-align:center}
td.c b{display:block;font-weight:600;font-variant-numeric:tabular-nums}
td.c i,td.f i{display:block;font-style:normal;font-size:11px;color:var(--muted-foreground,GrayText)}
.bar{display:block;height:4px;border-radius:2px;margin:3px 8px 2px;background:color-mix(in srgb,currentColor 18%,transparent);overflow:hidden}
.bar span{display:block;height:100%;background:currentColor}
.all{color:var(--success,#1a7f37)}.some{color:var(--warning,#9a6700)}.zero{color:var(--destructive,#cf222e)}.none{color:var(--muted-foreground,GrayText)}
tr.t td{font-weight:600;border-top:2px solid var(--border,color-mix(in srgb,CanvasText 30%,transparent))}
summary{cursor:pointer}
summary b{font-weight:600}
ul{margin:8px 0 0;padding:0;list-style:none;position:relative;width:min(640px,calc(100vw - 40px))}
li{padding:6px 0;border-top:1px dashed var(--border,color-mix(in srgb,CanvasText 12%,transparent))}
li q{display:block}
li span{display:block;font-size:11px;color:var(--muted-foreground,GrayText)}
</style>
<h1>What Pea knows</h1>
<p>${asks.length} asks at ${commit}, ${new Date().toISOString().slice(0, 10)}. Each cell is asks that pass out of asks that rung can score. Built, Told and Found are computed from this commit. Opens and Pea carry the date and commit of their oldest proof. A dash means not measured yet. Used counts calls in the field through doors only that family names; shared is the rest, through doors several families name, and not seen means telemetry cannot name the family's doors.</p>
<p>Walls: ${everyRefusalCode.length - stranded} of ${everyRefusalCode.length} refusal codes name the next door Pea should try; ${stranded} leave it stranded.</p>
<div class="w"><table>
<tr><th>What a coworker asks for</th>${heads.map((head) => `<th>${head}</th>`).join("")}</tr>
${body}
<tr class="t"><td class="f">All</td>${rungs(asks).map(cell).join("")}<td class="c none"><b>–</b>${field ? `<i>${field.days30.installs} installs, 30 days to ${field.to}</i>` : ""}</td></tr>
</table></div>
</html>
`;

if (process.argv.includes("--help")) console.log(HELP);
else {
  const at = process.argv.indexOf("--out");
  const out = resolve(
    at === -1 ? resolve(ROOT, ".artifacts/pea/scorecard.html") : process.argv[at + 1]!,
  );
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  console.log(out);
}
