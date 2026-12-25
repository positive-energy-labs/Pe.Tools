import type { CalcFitting, CalcInputs } from "./model.ts";
import type { DuctsCalcEdits } from "@pe/ducts-contract/duct-inputs";
import { ruleByKey, ruleWords } from "@pe/ducts-domain/loss-rules";
import type { ElementPart as SubjectPart } from "../../subject-text.tsx";

export const tableMeaning = (
  id: string,
  titles: Readonly<Record<string, string>>,
): string | null => {
  const title = titles[id.toUpperCase()];
  if (!title) return null;
  return title
    .replace(new RegExp(`^\\s*${id.replace(/[-]/g, "\\-")}\\s*`, "i"), "")
    .replace(/\s*\([^()]*\)\s*$/, "")
    .trim();
};

type GroupChoice = {
  key: string;
  label: string;
  sub: string;
  edits: DuctsCalcEdits | null;
  current: boolean;
};

type GroupMember = {
  key: string;
  subject: SubjectPart[];
  ids: number[];
  lossInWg: number | null;
  note: string | null;
};

export type FittingGroup = {
  key: string;
  kind: "rule" | "family" | "proposed";
  title: string;
  reach: string;
  table: string | null;
  tableMeaning: string | null;
  source: string;
  choices: GroupChoice[];
  clear: DuctsCalcEdits | null;
  members: GroupMember[];
  lossInWg: number | null;
  unpriced: number;
};

const endOf = (end: string) => {
  const [id, connector] = end.split(":").map(Number);
  return { id: id!, connector: connector! };
};
function memberSubject(f: CalcFitting): SubjectPart[] {
  if (!f.proposed) return [{ id: f.elementId! }];
  const [a, b] = f.proposed.pair.map(endOf);
  const { toward, towardConnector: connector } = f.proposed;
  return [a!, " to ", b!, ...(toward == null ? [] : [" → ", { id: toward, connector }])];
}
const idsOf = (parts: readonly SubjectPart[]) =>
  parts.flatMap((p) => (typeof p === "string" ? [] : [p.id]));

const ORDER = { proposed: 0, family: 1, rule: 2 } as const;

export function fittingGroups(
  fittings: readonly CalcFitting[],
  inputs: Pick<CalcInputs, "tables" | "assignments"> | null,
  titles: Readonly<Record<string, string>> = {},
): FittingGroup[] {
  const groups = new Map<
    string,
    { kind: FittingGroup["kind"]; rows: CalcFitting[]; name: string }
  >();
  for (const f of fittings) {
    const [kind, name] =
      f.ruleSource === "matched" && f.rule
        ? (["rule", f.rule] as const)
        : f.proposed
          ? (["proposed", [...f.proposed.pair].sort().join("|")] as const)
          : (["family", f.family ?? ""] as const);
    const key = `${kind}:${name}`;
    const g = groups.get(key) ?? { kind, rows: [], name };
    g.rows.push(f);
    groups.set(key, g);
  }
  for (const rule of Object.keys(inputs?.tables ?? {}))
    if (![...groups.values()].some((g) => g.rows.some((f) => f.rule === rule)))
      groups.set(`rule:${rule}`, { kind: "rule", rows: [], name: rule });
  for (const family of Object.keys(inputs?.assignments ?? {}))
    if (!groups.has(`family:${family}`))
      groups.set(`family:${family}`, { kind: "family", rows: [], name: family });

  const meaning = (t: string) => tableMeaning(t, titles);
  const sub = (t: string, reach: string) =>
    `${meaning(t) ?? "not served by this Revit's ASHRAE set"} · ${reach}`;
  const out: FittingGroup[] = [];
  for (const [key, g] of groups) {
    const members = g.rows.map((f): GroupMember => {
      const subject = memberSubject(f);
      return {
        key: f.key,
        subject,
        ids: idsOf(subject),
        lossInWg: f.lossInWg,
        note:
          f.unpriced ??
          (f.typed != null
            ? `typed ${f.typed} in-wg`
            : f.derivation
              ? `controlling path: ${f.derivation}`
              : null),
      };
    });
    const known = g.rows.filter((f) => f.lossInWg != null);
    const lossInWg = known.length ? known.reduce((a, f) => a + f.lossInWg!, 0) : null;
    const unpriced = g.rows.filter((f) => f.unpriced != null).length;
    const base = { key, kind: g.kind, members, lossInWg, unpriced };
    if (g.kind === "rule") {
      const rule = ruleByKey(g.name);
      const chosen = inputs?.tables[g.name];
      const table = (chosen?.value ?? rule?.table ?? g.rows[0]?.table ?? "").toUpperCase() || null;
      const reach = "every fitting this rule matches in the document";
      const options = [
        ...new Set([
          ...(rule ? [rule.table, ...rule.options] : []),
          ...g.rows.flatMap((f) => f.options),
        ]),
      ];
      const fallback = g.rows.length > 0 && g.rows.every((f) => f.tableSource === "fallback");
      out.push({
        ...base,
        title: rule ? ruleWords(rule) : g.name,
        reach: g.rows.length ? reach : `${reach}; none on this fan's walk`,
        table,
        tableMeaning: table ? meaning(table) : null,
        source: chosen ? chosen.source : fallback ? "fallback" : "default",
        choices: options.map((t) => ({
          key: t,
          label: t === rule?.table ? `${t} · rule default` : t,
          sub: sub(t, reach),
          current: t === table,
          edits:
            t === table
              ? null
              : t === rule?.table
                ? { tables: { [g.name]: null } }
                : { tables: { [g.name]: { table: t } } },
        })),
        clear: chosen?.source === "Work" ? { tables: { [g.name]: null } } : null,
      });
      continue;
    }
    if (g.kind === "family") {
      const assigned = inputs?.assignments[g.name];
      const rule = assigned ? ruleByKey(assigned.value) : undefined;
      const table = g.rows.find((f) => f.table)?.table ?? rule?.table ?? null;
      const reach = `every ${g.name || "fitting"} no rule matches, document-wide`;
      const candidates = g.rows[0]?.candidates ?? [];
      out.push({
        ...base,
        title: g.name || "unknown family",
        reach: g.rows.length ? reach : `${reach}; none on this fan's walk`,
        table,
        tableMeaning: table ? meaning(table) : null,
        source: assigned
          ? rule
            ? `assigned ${ruleWords(rule)}`
            : "assigned"
          : unpriced
            ? "not priced"
            : "auto",
        choices: g.name
          ? candidates.flatMap((c) =>
              c.tables.map((t, i) => ({
                key: `${c.rule}|${t}`,
                label: `${t} · as ${c.words}`,
                sub: sub(t, i === 0 ? reach : `${reach}; also every ${c.rule} fitting reads ${t}`),
                current: assigned?.value === c.rule && table === t,
                edits:
                  assigned?.value === c.rule && table === t
                    ? null
                    : {
                        assignments: { [g.name]: { rule: c.rule } },
                        ...(i === 0 ? {} : { tables: { [c.rule]: { table: t } } }),
                      },
              })),
            )
          : [],
        clear: assigned?.source === "Work" ? { assignments: { [g.name]: null } } : null,
      });
      continue;
    }
    const first = g.rows[0]!;
    out.push({
      ...base,
      title: first.family ?? `proposed ${first.proposed?.kind ?? "fitting"}`,
      reach: "this proposed fitting only; type a path drop on its ledger row",
      table: first.table,
      tableMeaning: first.table ? meaning(first.table) : null,
      source: first.typed != null ? "typed" : unpriced ? "not priced" : "auto",
      choices: [],
      clear: null,
    });
  }
  return out.sort(
    (a, b) =>
      ORDER[a.kind] - ORDER[b.kind] || a.title.localeCompare(b.title) || a.key.localeCompare(b.key),
  );
}
