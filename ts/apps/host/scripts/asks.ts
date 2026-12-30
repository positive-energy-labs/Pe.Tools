import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { capabilityFamilySchema } from "@pe/host-contracts/agent";
const capabilityFamilyIds = capabilityFamilySchema.options;
import { peaIndex, peaProductTools, peaAgentInstructions, searchIndex } from "@pe/mcps";
import { z } from "zod";
const HELP = "asks.ts [--check | --write | --json | --doors | --find <words> | --held [folder]]";
const ROOT = resolve(import.meta.dirname, "../../../..");
const HOME = resolve(ROOT, "eval/pea");

const HELD = ".private/pea/asks";

const askSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/),
  words: z.string().min(8),
  state: z.string().min(3),
  searchGap: z.string().trim().min(8).optional(),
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
const format = (...flags: string[]) =>
  spawnSync(
    process.execPath,
    [
      resolve(ROOT, "ts/node_modules/vite-plus/bin/vp"),
      "fmt",
      ...flags,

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

const flag = (name: string) => process.argv.includes(name);
const symbols = new Map(peaIndex.symbols.map((row) => [row.id, row]));
const coverage = (id: string) => (id.startsWith("skill:") ? id : symbols.get(id)?.card);
if (flag("--help")) console.log(HELP);
else if (flag("--doors"))
  console.log(
    [...symbols.keys(), ...Object.keys(peaProductTools).map((k) => "tool:" + k)].join("\n"),
  );
else if (flag("--find"))
  console.log(
    JSON.stringify(
      searchIndex(process.argv.slice(process.argv.indexOf("--find") + 1).join(" ")),
      null,
      2,
    ),
  );
else {
  const held = flag("--held");
  const families = readFamilies(
    resolve(
      ROOT,
      held ? (process.argv[process.argv.indexOf("--held") + 1] ?? HELD) : "eval/pea/asks",
    ),
  );
  const errors: string[] = [];
  if (peaIndex.violations.length || !symbols.size) errors.push("Invalid API index");
  const ids = new Set<string>(),
    covered = new Set<string>();
  let slowest = 0;
  const scored = families.flatMap(({ family, asks }) =>
    asks.map((ask) => {
      const fail = (reason: string) => errors.push(ask.id + " " + reason);
      if (!ask.id.startsWith(family + ".") || ids.has(ask.id)) fail("wrong family or duplicate ID");
      ids.add(ask.id);
      if ((ask.drive && !existsSync(resolve(ROOT, ask.drive))) || (ask.opens && !ask.drive))
        fail("missing drive");
      if (ask.words.includes("`") || [...symbols.keys()].some((id) => ask.words.includes(id)))
        fail("use coworker words");
      for (const door of ask.doors)
        if (!symbols.has(door) && !toolDoor(door) && !HARNESS_DOOR.test(door))
          fail("unknown door " + door);
      const indexed = ask.doors.filter((id) => symbols.has(id));
      const pods = Array.from({ length: 30 }, (_, i) => ({
        id: "pod:noisy-" + i,
        name: ask.words,
        summary: ask.words,
        finds: [ask.words],
      }));
      const clean = searchIndex(ask.words).builtins;
      const start = performance.now();
      const result = searchIndex(ask.words, pods);
      slowest = Math.max(slowest, performance.now() - start);
      if (JSON.stringify(clean) !== JSON.stringify(result.builtins) || !result.pods.length)
        fail("Pod crowd-out");
      const top = clean.map((r) => r.id);
      const found = indexed.length ? indexed.some((id) => top.includes(id)) : null;
      if (found === false && !ask.searchGap) fail("search miss " + indexed.join(", "));
      if (ask.searchGap && found !== false) fail("stale searchGap");
      for (const id of indexed) if (top.includes(id)) covered.add(coverage(id)!);
      return { ...ask, family, built: !!ask.doors.length, told: ask.doors.some(told), found };
    }),
  );
  if (!held)
    for (const card of new Set(
      peaIndex.symbols
        .filter((s) => s.stability === "stable" || s.kind === "skill")
        .map((s) => coverage(s.id)),
    ))
      if (!card || !covered.has(card)) errors.push("Uncovered " + card);
  if (slowest >= 200) errors.push("Search exceeded 200 ms");
  if (flag("--write")) format();
  if (flag("--check") && !format("--check")) errors.push("Format asks with --write");
  if (flag("--json")) console.log(JSON.stringify(scored));
  else
    console.log(
      scored.length +
        " asks, " +
        scored.filter((r) => r.found).length +
        " hits, " +
        scored.filter((r) => r.searchGap).length +
        " search gaps, " +
        covered.size +
        " cards/skills covered, 30 noisy Pods, slowest search " +
        slowest.toFixed(2) +
        " ms",
    );
  if (errors.length) stop(errors.join("\n"));
}
