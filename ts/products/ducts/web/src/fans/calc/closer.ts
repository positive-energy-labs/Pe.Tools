import type { CalcFitting } from "./model.ts";
import type { FanCloser } from "@pe/ducts/contract/fans/fans-inputs";
import { encounterKey } from "@pe/ducts/contract/finding-key.neutral";
import type { Stated } from "@pe/ducts/contract/duct-inputs";
import { ruleByKey, ruleWords } from "@pe/ducts/domain/loss-rules";
import { MAX_RULED_JOIN_GAP_IN } from "@pe/ducts/domain/kernel/inferred-joins";
import { tableMeaning } from "./fitting-groups.ts";
import type { CalcBlocker } from "./tiers.ts";
import { closerKind, healPair } from "./tiers.ts";

export type CloserAction =
  | { kind: "encounter"; key: string }
  | { kind: "rule"; pair: readonly [string, string] }
  | { kind: "cap"; end: { elementId: number; connector: number } }
  | { kind: "drop"; elementId: number; value: number; terminal: boolean; ref?: string }
  | { kind: "cfm"; elementId: number; value: number }
  | { kind: "unitCfm"; unitId: number; value: number }
  | { kind: "price"; family: string; rule: string; table: string | null }
  | { kind: "table"; rule: string; table: string }
  | { kind: "pathDrop"; key: string; value: number }
  | { kind: "select"; ids: readonly number[] };

export const DUCTS_FIXES: ReadonlySet<CloserAction["kind"]> = new Set([
  "encounter",
  "cap",
  "price",
  "table",
  "pathDrop",
]);

export type PriceChoice = { verb: string; detail: string; action: CloserAction };

type CloserInput = { unit: "cfm" | "in-wg"; placeholder: number | null };

export type CloserLink = { says: string; href: string };

export type Closer = {
  blocker: CalcBlocker;
  link?: CloserLink | null;
  says?: string;
  verb: string;
  refusal: string | null;
  input: CloserInput | null;
  action: CloserAction | null;
  secondary: {
    verb: string;
    refusal: string | null;
    action: CloserAction | null;
    link?: CloserLink | null;
  } | null;
  crossing: {
    verb: string;
    refusal: string | null;
    action: CloserAction | null;
    link?: CloserLink | null;
    distanceIn: number;
    first: boolean;
  } | null;
  choices?: readonly PriceChoice[] | null;
};

export type CloserContext = {
  terminalDrop: (Pick<Stated<number>, "value" | "source"> & { ref?: string | null }) | null;
  nameOf: (id: number) => string;
  wait: string | null;
  settings: CloserLink;
  fix?: (blocker: CalcBlocker) => FanCloser | null;
  terminal?: (elementId: number) => boolean;
  fan?: { unitId: number; name: string } | null;
  receiving?: (end: {
    elementId: number;
    connector?: number;
  }) => { unitId: number; name: string } | null;
  fittingOf?: (key: string) => CalcFitting | null;
  tableTitles?: Readonly<Record<string, string>>;
};

function priceChoices(
  row: CalcFitting,
  titles: Readonly<Record<string, string>> = {},
): PriceChoice[] {
  const means = (table: string) =>
    tableMeaning(table, titles) ?? "not served by this Revit's ASHRAE set";
  if (row.ruleSource === "matched" && row.rule) {
    const rule = ruleByKey(row.rule);
    const name = rule ? ruleWords(rule) : row.rule;
    return row.options
      .filter((table) => table !== row.table)
      .map((table) => ({
        verb: `price with ${table}`,
        detail: `${means(table)} · every ${name} in the document`,
        action: { kind: "table", rule: row.rule!, table },
      }));
  }
  if (!row.family) return [];
  return row.candidates.flatMap((c) =>
    c.tables.map((table, i) => ({
      verb: `price with ${table}`,
      detail: `${means(table)} · as ${c.words} · every ${row.family} no rule matches${i === 0 ? "" : `; every ${c.rule} fitting reads ${table} too`}`,
      action: {
        kind: "price" as const,
        family: row.family!,
        rule: c.rule,
        table: i === 0 ? null : table,
      },
    })),
  );
}

const candidateId = (blocker: CalcBlocker): number | null =>
  blocker.proposal?.to.elementId ?? blocker.closer.candidate?.toElementId ?? null;

export function describeCloser(
  blocker: CalcBlocker,
  typed: number | null,
  context: CloserContext,
): Closer {
  const closer = describeBase(blocker, typed, context);
  if (blocker.kind === "implausible-loss" && blocker.detail)
    return { ...closer, says: [blocker.detail, blocker.closer.note].filter(Boolean).join(". ") };
  const crossing = blocker.closer.crossing;
  if (!crossing || crossing.distanceIn > MAX_RULED_JOIN_GAP_IN) return closer;
  const near = blocker.closer.candidate?.gapIn ?? blocker.proposal?.gapIn;
  return {
    ...closer,
    crossing: {
      verb: `Treat as joined with ${context.nameOf(crossing.toElementId)} (crosses ${crossing.classes[0]}→${crossing.classes[1]} air)`,
      refusal: context.wait,
      action: { kind: "rule", pair: crossing.pair },
      distanceIn: crossing.distanceIn,
      first: near == null || crossing.distanceIn < near,
    },
  };
}

function describeBase(blocker: CalcBlocker, typed: number | null, context: CloserContext): Closer {
  const base = { blocker, input: null, action: null, secondary: null, crossing: null };
  const refuse = (verb: string, refusal: string): Closer => ({ ...base, verb, refusal });
  const live = (verb: string, action: CloserAction, input: CloserInput | null = null): Closer => ({
    ...base,
    verb,
    refusal: context.wait,
    input,
    action,
  });
  const fix = context.fix?.(blocker) ?? null;
  if (blocker.kind === "backflow" && fix?.kind === "none")
    return refuse("correct host pressure", fix.reason);
  if (fix?.kind === "encounter")
    return live("rule encounter", {
      kind: "encounter",
      key: encounterKey(fix.encounter),
    });
  const cell = fix?.kind === "cell" ? fix : null;
  const terminal = cell
    ? cell.target.segment === "terminalDrops" || cell.target.segment === "flows"
    : (context.terminal?.(blocker.elementId) ?? false);
  const pair = healPair(blocker);
  const says = `${blocker.detail}. ${blocker.closer.note}`;
  const to = candidateId(blocker);
  const toName = to == null ? null : context.nameOf(to);

  switch (blocker.kind) {
    case "open-end":
    case "inferred-join": {
      const cap: CloserAction | null =
        blocker.connector == null
          ? null
          : { kind: "cap", end: { elementId: blocker.elementId, connector: blocker.connector } };
      const secondary = cap && { verb: "rule capped", refusal: context.wait, action: cap };
      const gap = blocker.proposal?.gapIn ?? blocker.closer.candidate?.gapIn;
      const near = `${gap?.toFixed(1)} in gap to ${toName}`;
      if (pair && to != null && blocker.proposal && gap! <= MAX_RULED_JOIN_GAP_IN)
        return {
          ...live("Treat as joined", { kind: "rule", pair }),
          secondary,
          says: `for this calculation only, nothing changes in Revit · ${near}, ${blocker.proposal.fittingChange ? "offset or resized" : "in line"}`,
        };
      if (pair && to != null)
        return {
          ...live("Select in Revit", { kind: "select", ids: [blocker.elementId, to] }),
          says: `${near}${gap! > MAX_RULED_JOIN_GAP_IN ? " is too far to treat as joined" : ""}; draw it in Revit`,
        };
      return cap
        ? live("rule capped", cap)
        : refuse("rule in Revit", "No candidate and no connector; rule the end in Revit");
    }
    case "not-priced":
    case "implausible-loss": {
      const row = blocker.fitting ? (context.fittingOf?.(blocker.fitting) ?? null) : null;
      if (!row) return refuse(`rule ${blocker.kind}`, blocker.closer.note || "Read inputs detail");
      const choices = priceChoices(row, context.tableTitles);
      const input: CloserInput = { unit: "in-wg", placeholder: null };
      const { toward = null, towardConnector } = row.proposed ?? {};
      const port = towardConnector == null ? "" : ` port ${towardConnector}`;
      const refused =
        blocker.kind === "implausible-loss" && row.table
          ? `Priced with ${row.table}, but the result was refused as implausible; ${choices.length ? "choose another table or " : ""}type ${row.proposed ? "this path's" : "its"} drop in in-wg`
          : null;
      const typedVerb =
        typed == null
          ? null
          : row.proposed
            ? {
                verb: `set path drop ${typed} in-wg${toward == null ? " (straight)" : ` → ${context.nameOf(toward)}${port}`}`,
                refusal: context.wait,
                action: { kind: "pathDrop" as const, key: row.key, value: typed },
              }
            : {
                verb: `set drop ${typed} in-wg`,
                refusal: context.wait,
                action: {
                  kind: "drop" as const,
                  elementId: blocker.elementId,
                  value: typed,
                  terminal: false,
                },
              };
      if (choices.length)
        return {
          ...base,
          verb: "price with…",
          refusal: context.wait,
          input,
          action: null,
          secondary: typedVerb,
          choices,
          ...(refused && { says: refused }),
        };
      return typedVerb
        ? { ...live(typedVerb.verb, typedVerb.action, input) }
        : {
            ...refuse(
              row.proposed ? "set path drop" : "set drop",
              refused ??
                (row.proposed
                  ? "No table prices this path; type its drop in in-wg"
                  : "No table fits this fitting; type its drop in in-wg"),
            ),
            input,
          };
    }
    case "unknown-drop": {
      const fallback = cell?.offers[0] ?? (terminal ? context.terminalDrop : null);
      const input: CloserInput = { unit: "in-wg", placeholder: fallback?.value ?? null };
      if (typed != null)
        return live(
          `set drop ${typed} in-wg`,
          { kind: "drop", elementId: blocker.elementId, value: typed, terminal },
          input,
        );
      return fallback == null
        ? { ...refuse("set drop", "Type the drop in in-wg"), input }
        : live(
            `set drop ${fallback.value} in-wg (${fallback.source}${fallback.ref ? ` ${fallback.ref}` : ""})`,
            {
              kind: "drop",
              elementId: blocker.elementId,
              value: fallback.value,
              terminal,
              ref: [fallback.source, fallback.ref].filter(Boolean).join(" "),
            },
            input,
          );
    }
    case "write-target":
      return { ...base, verb: context.settings.says, refusal: null, link: context.settings, says };
    case "no-flow": {
      const secondary = {
        verb: context.settings.says,
        refusal: null,
        action: null,
        link: context.settings,
      };
      const input: CloserInput = { unit: "cfm", placeholder: null };
      const own =
        context.receiving?.(blocker) ??
        (cell?.target.segment === "equipmentFlows" ? context.fan : null);
      const verb = own ? `set ${own.name} design flow` : "set flow";
      if (typed == null)
        return {
          ...refuse(verb, own ? "Type the unit's design cfm" : "Type the cfm"),
          input,
          secondary,
          says,
        };
      const action: CloserAction = own
        ? { kind: "unitCfm", unitId: own.unitId, value: typed }
        : { kind: "cfm", elementId: blocker.elementId, value: typed };
      return { ...live(`${verb} ${typed} cfm`, action, input), secondary, says };
    }
    default:
      if (pair && toName) return live(`accept ruling → ${toName}`, { kind: "rule", pair });
      return closerKind(blocker) === "default"
        ? refuse("re-read", blocker.closer.note || "Re-read with the element in scope")
        : refuse(`rule ${blocker.kind}`, blocker.closer.note || "No candidate pair to rule");
  }
}
