import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { capabilityFamilyIds, findCapabilities, type Capability } from "@pe/host-contracts/agent";
import { everyRefusalCode, walls } from "@pe/host-contracts/agent/walls";
import { peaAgentInstructions, peaProductTools } from "@pe/mcps";
import { buildCapabilities } from "@pe/product-catalog/capability-rows";
import { z } from "zod";
import { catalogWorkSpecs } from "../src/catalog-work-actions.ts";
import { createRouteRegistrations } from "../src/catalog/routes.ts";
import { defaultCapabilityIcon, capabilityFamilyOf } from "@pe/host-contracts/agent";
import { scriptSourceRevision } from "../src/script-revision.ts";

const HELP = `asks.ts [--check | --write | --json | --doors | --find <words> | --held [folder]]

An ask is what a coworker types to Pea, never naming the feature. Asks are the one stored truth about
whether Pea knows what it can do; every score is derived from them.

  eval/pea/asks/<family>.json   { title, after, asks: [{ id, words, state, doors, done, from }] }
    id      <family>.<slug>, unique
    words   the coworker's own words. No capability key, tool name or backticks.
    state   the situation it starts in: "Revit closed", "a prompt is up in a Revit Pe started"
    broken  true when the state is a fault Pea has to get past
    doors   keys that count as reaching the capability: a pe_find row (op:, route:, skill:), an
            always-loaded tool (tool:read_document), or a harness door (shell:pea browser, t3:schedule_task).
            Empty when no door exists yet; the ask then records the gap.
    done    the fact a second-path readback must show
    never   what must not happen (a write to the real model, an invented stamped number)
    drive   the proof, test or drive, from the repo root, that sets up state, opens a door and checks done
    opens   { commit, date } of the last time it passed
    from    where the words came from

  (no flag)   the cheap scorecard: built, told, found per family
  --check     the gate: asks are valid, no found ask was lost, no new door lacks an ask, no new wall
              strands Pea, and every wall's next door exists
  --write     bank gains into eval/pea/ratchet.json. It never drops a found ask that still exists
              and never adds a wall to strands.
  --json      every ask with its rungs, for the scorecard page and the drives
  --doors     every key an ask may name as a door, with what it does
  --find      the rows Pea's search returns for some words
  --held      the same table for the held-out asks in .private/pea/asks, which are never committed and
              never read while search terms or guidance are written. Prints counts, never their words.

The scorecard page (family by rung, with what was proven when): node apps/host/scripts/asks-page.ts
Why it is built this way: docs/adr/0082-pea-knows-a-capability-when-a-coworkers-words-reach-it.md
`;

const ROOT = resolve(import.meta.dirname, "../../../..");
const HOME = resolve(ROOT, "eval/pea");
const RATCHET = resolve(HOME, "ratchet.json");
const HELD = ".private/pea/asks";

const askSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/),
  words: z.string().min(8),
  state: z.string().min(3),
  broken: z.literal(true).optional(),
  doors: z.array(z.string().min(3)),
  done: z.string().min(8),
  never: z.string().min(8).optional(),
  drive: z.string().optional(),
  opens: z
    .strictObject({ commit: z.string().regex(/^[0-9a-f]{10,40}$/), date: z.iso.date() })
    .optional(),
  from: z.string().min(3),
});
const familySchema = z.strictObject({
  title: z.string().min(3),
  after: z.string().min(3),
  asks: z.array(askSchema),
});
const ratchetSchema = z.strictObject({
  found: z.array(z.string()),
  unasked: z.array(z.string()),
  strands: z.array(z.string()),
});
type Ask = z.infer<typeof askSchema> & { family: string };

const index = z
  .object({
    violations: z.array(z.unknown()).max(0),
    symbols: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          kind: z.string(),
          summary: z.string(),
          finds: z.array(z.string()),
          family: z.string(),
          source: z.string(),
        }),
      )
      .min(1),
  })
  .parse(JSON.parse(readFileSync(resolve(ROOT, "ts/.generated/api-index/api.json"), "utf8")));

function catalogRows(): Capability[] {
  const unbound: Parameters<typeof createRouteRegistrations>[0] = () => {
    throw new Error("asks.ts builds the catalog without a host");
  };
  const rows = buildCapabilities(
    {
      ops: [],
      routes: [
        ...createRouteRegistrations(unbound).map(({ spec }) => spec),
        ...Object.values(catalogWorkSpecs),
      ],
      packages: [],
      skills: [],
    },
    scriptSourceRevision,
  );
  for (const entry of index.symbols) {
    const skill = entry.kind === "skill";
    const name = entry.name.split("/").at(-1)!;
    const key = skill ? `skill:@product/skills/${name}` : entry.id;
    const kind = skill ? "skill" : "document";
    const family = capabilityFamilyOf(key);
    rows.push({
      key,
      kind,
      icon: defaultCapabilityIcon(kind),
      title: skill ? name.replaceAll("-", " ").replace(/^./, (c) => c.toUpperCase()) : entry.name,
      description: entry.summary,
      finds: entry.finds,
      needs: "nothing",
      effect: "query",
      mutates: false,
      input: {},
      source: skill ? "skills" : entry.source,
      rank: skill ? 3 : 1,
      ...(family ? { family } : {}),
    });
  }
  return rows;
}

const format = (...flags: string[]) =>
  spawnSync(
    process.execPath,
    [
      resolve(ROOT, "ts/node_modules/vite-plus/bin/vp"),
      "fmt",
      ...flags,
      RATCHET,
      ...readdirSync(resolve(HOME, "asks")).map((name) => resolve(HOME, "asks", name)),
    ],
    { cwd: resolve(ROOT, "ts"), encoding: "utf8" },
  ).status === 0;

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

function readFamilies(folder: string) {
  const home = relative(ROOT, folder);
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const family = basename(name, ".json");
      if (!capabilityFamilyIds.some((id) => id === family))
        stop(
          `${home}/${name}: "${family}" is not a capability family. An ask file is named for the family that should answer it, and the families are the catalog's (ts/packages/host-contracts/src/agent/capability-family.ts): ${capabilityFamilyIds.join(", ")}. Move these asks into the file of the family they belong to and start each id with that family.`,
        );
      const parsed = familySchema.safeParse(
        JSON.parse(readFileSync(resolve(folder, name), "utf8")),
      );
      if (!parsed.success)
        stop(`${home}/${name} is not an ask file:\n${z.prettifyError(parsed.error)}`);
      return { family, ...parsed.data };
    });
}

const HARNESS_DOOR = /^(shell|t3):[a-z][a-z0-9_ -]*$/;
const toolDoor = (door: string) =>
  door.startsWith("tool:") && Object.hasOwn(peaProductTools, door.slice("tool:".length));
const alwaysLoaded = [
  peaAgentInstructions,
  ...Object.values(peaProductTools).map((tool) => tool.description ?? ""),
].join("\n");
const told = (door: string) =>
  toolDoor(door) ||
  new RegExp(
    `(?<![\\w.:-])${RegExp.escape(door.replace(/^(shell|t3):/, ""))}(?![\\w-]|\\.\\w)`,
  ).test(alwaysLoaded);

function score(rows: readonly Capability[], ask: Ask) {
  const keys = new Set(rows.map((row) => row.key));
  const searchable = ask.doors.filter((door) => keys.has(door));
  const top = findCapabilities(rows, { query: ask.words }).map((row) => row.key);
  return {
    built: ask.doors.length > 0,
    told: ask.doors.some(told),
    found: searchable.length ? searchable.some((door) => top.includes(door)) : null,
    top,
  };
}

function problems(rows: readonly Capability[], asks: readonly Ask[]) {
  const keys = new Set(rows.map((row) => row.key));
  const named = [...keys, ...Object.keys(peaProductTools)].filter((name) => name.length > 5);
  const seen = new Set<string>();
  const homeless = rows
    .filter(
      (row) =>
        !row.family && !index.symbols.some((symbol) => symbol.id === row.key && symbol.family),
    )
    .map(
      (row) =>
        `${row.key} has no family. Pea's prompt tells it what it can do one family at a time, so a capability outside every family is one Pea is never told about. Add its key prefix to the family a coworker would look under, in familyKeys (ts/packages/host-contracts/src/agent/capability-family.ts).`,
    );
  const said = asks.flatMap((ask) => {
    const said: string[] = [];
    if (!ask.id.startsWith(`${ask.family}.`))
      said.push(`its id must start with its file's family, "${ask.family}."`);
    if (seen.has(ask.id)) said.push("another ask already has this id");
    seen.add(ask.id);
    const leaked = named.find((name) => ask.words.includes(name)) ?? ask.words.match(/`/)?.[0];
    if (leaked)
      said.push(
        `its words contain "${leaked}". A coworker does not know our names; an ask that names the feature measures nothing. Say what they want in their words.`,
      );
    for (const door of ask.doors)
      if (!keys.has(door) && !toolDoor(door) && !HARNESS_DOOR.test(door))
        said.push(
          `door "${door}" is not a row pe_find can return, a Pea tool (tool:<id>) or a harness door (shell:<command>, t3:<tool>). Run --find with the ask's words to see real keys. If nothing does this yet, leave doors empty: the ask then records the missing door.`,
        );
    if (ask.drive && !existsSync(resolve(ROOT, ask.drive)))
      said.push(`its drive ${ask.drive} does not exist`);
    if (ask.opens && !ask.drive) said.push("opens records a drive's pass, so it needs drive");
    return said.map((line) => `Ask ${ask.id}: ${line}`);
  });
  return [...homeless, ...said];
}

function measure(folder = resolve(HOME, "asks")) {
  const rows = catalogRows();
  const families = readFamilies(folder);
  const asks = families.flatMap(({ family, asks }) => asks.map((ask) => ({ ...ask, family })));
  const scored = asks.map((ask) => ({ ask, ...score(rows, ask) }));
  const doors = new Set(asks.flatMap((ask) => ask.doors));
  return {
    rows,
    families,
    scored,
    problems: problems(rows, asks),
    found: scored
      .filter(({ found }) => found)
      .map(({ ask }) => ask.id)
      .sort(),
    unasked: rows
      .filter((row) => (row.kind === "op" || row.kind === "skill") && !doors.has(row.key))
      .map((row) => row.key)
      .sort(),
  };
}

function ratchetProblems(now: ReturnType<typeof measure>) {
  const banked = ratchetSchema.parse(JSON.parse(readFileSync(RATCHET, "utf8")));
  const byId = new Map(now.scored.map((entry) => [entry.ask.id, entry]));
  const lost = banked.found.filter((id) => byId.has(id) && !now.found.includes(id));
  const strangers = now.unasked.filter((key) => !banked.unasked.includes(key));
  const stale =
    now.found.some((id) => !banked.found.includes(id)) ||
    banked.found.some((id) => !byId.has(id)) ||
    banked.unasked.some((key) => !now.unasked.includes(key));
  return [
    ...lost.map((id) => {
      const entry = byId.get(id)!;
      return `Lost: "${entry.ask.words}" (${id}) no longer finds ${entry.ask.doors.join(" or ")}. Pea's search now answers ${entry.top.join(", ") || "nothing"}. A coworker's words reached this door before your change; restore that (title, search terms or ranker), do not edit the ask.`;
    }),
    ...strangers.map(
      (key) =>
        `No ask reaches ${key}. Pea knows a capability only when a coworker's plain words lead to it, so a new door lands with at least one ask in eval/pea/asks/<family>.json: what they would type without naming it, the state it starts in, and the readback that proves it worked. See node apps/host/scripts/asks.ts --help.`,
    ),
    ...(stale && !lost.length && !strangers.length
      ? [
          "eval/pea/ratchet.json is behind: asks were added, removed or newly found. Bank it: mise run asks --write",
        ]
      : []),
  ];
}

const WALLS = "ts/packages/host-contracts/src/agent/walls.ts";
const strands = () => everyRefusalCode.filter((code) => walls[code] === null).sort();

function wallProblems(rows: readonly Capability[]) {
  const banked = ratchetSchema.parse(JSON.parse(readFileSync(RATCHET, "utf8"))).strands;
  const keys = new Set(rows.map((row) => row.key));
  const now: readonly string[] = strands();
  const strangers = now.filter((code) => !banked.includes(code));
  const dead = everyRefusalCode.flatMap((code) => {
    const next: string | null = walls[code];
    return next?.includes(":") && !keys.has(next) ? [{ code, next }] : [];
  });
  return [
    ...dead.map(
      ({ code, next }) =>
        `Wall ${code} sends Pea to ${next}, which is not a row pe_find can return. Name a door that exists (--doors lists them) in ${WALLS}.`,
    ),
    ...strangers.map(
      (code) =>
        `Wall ${code} strands Pea. A wall is a refusal code, and every refusal names the next door Pea should try, so a new one lands with its door in ${WALLS}: a key from --doors (op:, route:, skill:), "person" when only the person can do it and the reason says what, "again" for the same call after fixing what the reason names or after a moment, or "internal" for a fault in Pe itself. null is only for the walls already listed under strands in eval/pea/ratchet.json.`,
    ),
    ...(!strangers.length && banked.some((code) => !now.includes(code))
      ? [
          "eval/pea/ratchet.json is behind: walls gained a next door. Bank it: mise run asks --write",
        ]
      : []),
  ];
}

function wallLine() {
  const stranded = strands().length;
  return `${everyRefusalCode.length} refusal codes: ${everyRefusalCode.length - stranded} name a next door, ${stranded} strand Pea.`;
}

function table(now: ReturnType<typeof measure>) {
  const line = (label: string, entries: typeof now.scored) => {
    const searchable = entries.filter(({ found }) => found !== null);
    const count = (key: "built" | "told" | "found") => entries.filter((entry) => entry[key]).length;
    return `${label.padEnd(18)} ${String(entries.length).padStart(4)} ${String(count("built")).padStart(6)} ${String(count("told")).padStart(5)} ${`${count("found")}/${searchable.length}`.padStart(8)}`;
  };
  return [
    `${"family".padEnd(18)} asks  built  told    found`,
    ...now.families.map(({ family }) =>
      line(
        family,
        now.scored.filter(({ ask }) => ask.family === family),
      ),
    ),
    line("all", now.scored),
    `${now.unasked.length} of ${now.rows.filter((row) => row.kind === "op" || row.kind === "skill").length} operations and skills have no ask.`,
    wallLine(),
  ].join("\n");
}

const flag = (name: string) => process.argv.includes(name);
if (flag("--help")) console.log(HELP);
else if (flag("--doors")) {
  for (const row of catalogRows())
    console.log(
      `${row.key}\t${row.title}\t${row.description.split(/(?<=\.)\s/)[0]?.slice(0, 160)}`,
    );
  for (const [id, tool] of Object.entries(peaProductTools))
    console.log(`tool:${id}\t${id}\t${(tool.description ?? "").slice(0, 160)}`);
} else if (flag("--find")) {
  const words = process.argv.slice(process.argv.indexOf("--find") + 1).join(" ");
  for (const row of findCapabilities(catalogRows(), { query: words }))
    console.log(`${row.key.padEnd(44)} ${row.title}`);
} else if (flag("--held")) {
  const folder = resolve(ROOT, process.argv[process.argv.indexOf("--held") + 1] ?? HELD);
  if (!existsSync(folder))
    stop(
      `No held-out asks at ${folder}. They are never committed; they live in the main checkout's ${HELD}. Pass that folder: --held <folder>.`,
    );
  const now = measure(folder);
  if (now.problems.length) stop(now.problems.join("\n"));
  console.log(table(now).split("\n").slice(0, -2).join("\n"));
} else {
  const now = measure();
  if (now.problems.length) {
    console.error(now.problems.join("\n"));
    process.exit(1);
  }
  if (flag("--write")) {
    const banked = existsSync(RATCHET)
      ? ratchetSchema.parse(JSON.parse(readFileSync(RATCHET, "utf8")))
      : { found: [], unasked: now.unasked, strands: strands() };
    const ids = new Set(now.scored.map(({ ask }) => ask.id));
    const kept = banked.found.filter((id) => ids.has(id));
    const found = [...new Set([...kept, ...now.found])].sort();
    const unasked = now.unasked.filter((key) => banked.unasked.includes(key));
    const bankedStrands = strands().filter((code) => banked.strands.includes(code));
    writeFileSync(
      RATCHET,
      `${JSON.stringify({ found, unasked, strands: bankedStrands }, null, 2)}\n`,
    );
    format();
  }
  if (flag("--check") || flag("--write")) {
    const red = [
      ...ratchetProblems(now),
      ...wallProblems(now.rows),
      ...(format("--check")
        ? []
        : [
            "Files under eval/pea are not in the repo's format. The formatter cannot reach them from ts, so this command formats them: mise run asks --write",
          ]),
    ];
    if (red.length) {
      console.error(red.join("\n"));
      process.exit(1);
    }
  }
  if (flag("--json"))
    console.log(
      JSON.stringify(
        now.scored.map(({ ask, top: _, ...rungs }) => ({ ...ask, ...rungs })),
        null,
        2,
      ),
    );
  else console.log(table(now));
}
