import api from "../../../../.generated/api-index/api.json" with { type: "json" };
import { bundledPeaSkills } from "@pe/product-catalog/skills";

export const index = api;
export interface SearchRow {
  id: string;
  name: string;
  summary: string;
  finds?: readonly string[];
  card?: string;
  source?: string;
}
const words = (value: string) =>
  value
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter(
      (w) =>
        w.length > 2 &&
        !/^(revit|the|this|that|and|for|from|you|can|with|our|what|are|which|how|have|all|into|was|want|show|please)$/.test(
          w,
        ),
    )
    .map((w) => w.replace(/s$/, "")) ?? [];
const prepare = (row: SearchRow) => ({
  row,
  primary: new Set(words([row.name, row.card, ...(row.finds ?? [])].join(" "))),
  secondary: new Set(words(row.summary)),
});
const builtinRows = api.symbols.map(prepare);
export function searchIndex(query: string, pods: readonly SearchRow[] = []) {
  const tokens = new Set(words(query));
  const q = query.toLowerCase();
  const rank = (rows: typeof builtinRows) =>
    rows
      .map(({ row, primary, secondary }) => {
        let score =
          row.id.toLowerCase() === q || row.name.toLowerCase() === q
            ? 100
            : !tokens.size && row.id.toLowerCase().includes(q)
              ? 1
              : 0;
        for (const word of tokens) score += primary.has(word) ? 4 : secondary.has(word) ? 1 : 0;
        for (const phrase of row.finds ?? [])
          if (
            phrase.length >= 3 &&
            (phrase.includes(" ")
              ? q.includes(phrase.toLowerCase())
              : tokens.has(phrase.toLowerCase()))
          )
            score += 8;
        return { row, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id))
      .slice(0, 8)
      .map(({ row }) => ({
        id: row.id,
        card: row.id.startsWith("skill:") ? row.id : row.card,
        summary: row.summary.slice(0, 250),
        source: row.source,
      }));
  return { builtins: rank(builtinRows), pods: rank(pods.map(prepare)) };
}

export function readCard(id: string) {
  const symbol = api.symbols.find((s) => s.id === id);
  if (symbol?.kind === "skill") {
    const skill = bundledPeaSkills.find((s) => s.name === symbol.name.split("/").at(-1));
    if (skill) return skill.content;
  }
  const key = symbol?.card ?? id;
  if (Object.hasOwn(api.cardText, key)) return api.cardText[key as keyof typeof api.cardText];
  throw Error("Unknown card. Use find() for the family map.");
}
