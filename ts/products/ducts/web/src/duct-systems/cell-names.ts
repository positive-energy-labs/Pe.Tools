import { decode } from "@pe/host-contracts/agent/subject-ref";
import { plainKind, spaced, type CellKind } from "@pe/host-contracts/agent/cell-kind";
import { subjectsOf } from "@pe/ducts-contract/finding-key.neutral";
import { modelValue } from "@pe/ducts-domain/calc/inputs";
import { catalogLinkKey } from "@pe/ducts-domain/catalog";
import { elementLabeler } from "@pe/ducts-domain/element-label";
import { ruleByKey, ruleWords } from "@pe/ducts-domain/loss-rules";
import { suggestKind } from "@pe/ducts-domain/roster";
import { recordedRulings, rulingsNote } from "@pe/ducts-domain/rulings";
import { groupLabels } from "@pe/ducts-domain/words";
import { FIRM_COLOURS } from "../colours.ts";
import { typeName } from "../element-names.tsx";
import type { DuctsNetworkData, DuctsPricingData } from "./context.ts";
import { designCalc } from "./design-calc.ts";

const FIRM_TAG = "PE_G___TagInstance";
const JOIN = { connect: "confirm the join", ignore: "break the join" };
const RULINGS: Record<string, { word: string; says?: Record<string, string> }> = {
  proximity: { word: "Inferred join", says: JOIN },
  join: { word: "Join", says: JOIN },
  encounter: { word: "Fan tie-in", says: { connect: "accept", ignore: "refuse" } },
};

interface CellWord {
  readonly label?: string;
  readonly kind?: CellKind;
  readonly current: unknown;
}
const saying = (empty: string, display: (value: any) => string): CellKind => ({
  ...plainKind,
  rows: undefined,
  display: (value) => (value == null ? empty : typeof value === "string" ? value : display(value)),
});
const drop = saying("blank", (value) => `${value.inWg} in-wg`);
const table = saying("none", (value) => value.table.toUpperCase());
const shared = (values: readonly unknown[]) =>
  new Set(values.map((value) => JSON.stringify(value))).size > 1 ? "varies" : values[0];
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const ruleName = (key: string) => {
  const rule = ruleByKey(key);
  return rule ? ruleWords(rule).replace("  ", " ").replace(/ · $/, "") : spaced(key);
};
const linkName = (key: string) => {
  try {
    const [family, type] = JSON.parse(key) as string[];
    return type ? typeName({ family, type }) : `${family} · every type`;
  } catch {
    return spaced(key);
  }
};

export function ductCells(
  pricing: DuctsPricingData | null | undefined,
  network: DuctsNetworkData | null | undefined,
) {
  const nodes = network?.nodes ?? [];
  const segments = network?.segments ?? [];
  const label = network && elementLabeler(network, { unique: true });
  const systems = network && groupLabels(network);
  const nameOf = (key: string | number) => {
    const at = [...nodes, ...segments].find((e) => e.uniqueId === key || e.id === key);
    if (!label) return "an element not read yet";
    return at ? label(at.id) : "an element outside this read";
  };
  const endsOf = (kind: string, key: string) =>
    subjectsOf(kind, key)
      .map(({ uniqueId, connector }) =>
        Number.isInteger(connector) ? `${nameOf(uniqueId)} port ${connector}` : nameOf(uniqueId),
      )
      .join(" and ");
  const groupName = (key: string) => systems?.get(key) ?? "the duct network";
  const inModel = (cell: string, matches: (node: (typeof nodes)[number]) => boolean) =>
    network
      ? shared(nodes.filter(matches).map((node) => modelValue(network, cell, node.uniqueId)))
      : undefined;

  const assumption = (key: string): CellWord => {
    const at = key.indexOf(":");
    const [head, rest] = [key.slice(0, Math.max(at, 0)), key.slice(at + 1)];
    if (head === "flex-roughness")
      return {
        label: `${rest} · Flex roughness`,
        kind: saying("no roughness set", (value) => `${value.ft} ft`),
        current: shared(
          segments
            .filter((segment) => segment.type === rest)
            .map((segment) => ({ ft: segment.roughness.valueFt })),
        ),
      };
    if (head === "fan-static") {
      const id = rest.replace(/^UniqueId:/, "");
      const unit = nodes.find((node) => node.uniqueId === id || String(node.id) === id);
      return {
        label: `${capital(nameOf(unit?.id ?? id))} · Fan static`,
        kind: drop,
        current: inModel("ratedEsp", (node) => node.id === unit?.id),
      };
    }
    if (head === "component-drop") {
      const [pair = "", toward = "straight"] = rest.split(">");
      const ends = endsOf("proposed", pair);
      const way = toward === "straight" ? "straight through" : `toward ${nameOf(toward)}`;
      return ends
        ? { label: `${capital(ends)} · Proposed fitting drop ${way}`, kind: drop, current: null }
        : {
            label: `${rest} · Part drop`,
            kind: drop,
            current: inModel("componentDrops", (node) => node.family === rest),
          };
    }
    const { word = capital(spaced(head)) || "Ruling", says } = RULINGS[head] ?? {};
    const decisions = pricing?.decisions;
    const verdict = recordedRulings(decisions).find(
      (row) => row.segment === "assumptions" && row.key === key,
    )?.value;
    const unread = !decisions || rulingsNote(decisions);
    return {
      label: `${capital(endsOf(head, key) || nameOf(""))} · ${word}`,
      kind: saying("no ruling", (value) => says?.[value.verdict] ?? value.verdict),
      current: verdict ? { kind: "verdict", verdict } : unread ? undefined : null,
    };
  };

  return ([cell, key = ""]: readonly (string | number)[]): CellWord => {
    const name = String(key);
    const criterion = designCalc.bindings[String(cell)];
    if (criterion?.model)
      return {
        current: pricing ? criterion.model({ settings: pricing.settings })?.value : undefined,
      };
    switch (cell) {
      case "assumptions":
        return assumption(name);
      case "rules": {
        const stored = network?.store?.rules[name]?.table ?? ruleByKey(name)?.table;
        return {
          label: `${ruleName(name)} · Loss table`,
          kind: table,
          current: network && !network.storeError ? (stored ? { table: stored } : null) : undefined,
        };
      }
      case "catalogs":
        return {
          label: `${linkName(name)} · Catalog table`,
          kind: table,
          current: shared(
            nodes
              .filter((node) =>
                [node.type, ""].some((type) => catalogLinkKey(node.family, type) === name),
              )
              .map(({ facts }) => {
                const linked = facts.find((fact) => fact.key === "Pe_Catalog")?.text?.trim();
                return linked ? { table: linked } : null;
              }),
          ),
        };
      case "ruleAssignments":
        return {
          label: `${name} · Priced as`,
          kind: saying("each fitting's own match", (value) => ruleName(value.rule)),
          current: null,
        };
      case "kinds":
        return {
          label: `${linkName(name)} · Unit kind`,
          kind: saying("no kind set", (value) => spaced(value.kind)),
          current: shared(
            nodes
              .filter((node) => catalogLinkKey(node.family, node.type) === name)
              .map((node) => ({ kind: suggestKind(node).kind })),
          ),
        };
      case "subject":
        return {
          label: `${groupName(name)} · Duct order`,
          kind: saying("none", (ids) => ids.map(nameOf).join(", ")),
          current: null,
        };
      case "labelParameter":
        return {
          label: "Parameter that names equipment",
          kind: saying(FIRM_TAG, String),
          current: FIRM_TAG,
        };
      case "workingPhase":
        return { kind: saying("every phase", String), current: null };
      case "systemColours":
        return { current: FIRM_COLOURS };
      case "writeIntent":
        return {
          label: "Write scope",
          kind: saying("none", (value) => {
            const { groups = [], cells = [], fan } = value;
            const on = network?.systems.find((system) => system.id === fan?.systemId)?.name;
            return (
              [
                ...groups.map((code: string) => {
                  const ref = decode(code);
                  return groupName(ref.ok ? String(ref.value.key) : "");
                }),
                ...cells.map(([, rule]: string[]) => ruleName(rule!)),
                ...(fan ? [`${nameOf(fan.unitId)} as the fan of ${on ?? "its system"}`] : []),
              ].join(", ") || "none"
            );
          }),
          current: null,
        };
      default:
        return { current: undefined };
    }
  };
}
