import {
  type Capability,
  doCapabilityKindOf,
  type capabilityFindQuerySchema,
} from "@pe/host-contracts/agent";
import type { z } from "zod";
type CapabilityQuery = z.output<typeof capabilityFindQuerySchema>;
export function findCapabilities(
  rows: readonly Capability[],
  query: CapabilityQuery,
): Capability[] {
  const terms = [
    ...new Set(
      rawWords(query.query ?? "")
        .filter((word) => !stopWords.has(word))
        .map(stem),
    ),
  ];
  const scores = new Map<Capability, number>();
  for (const term of terms) {
    const hits = rows.flatMap((row) => {
      const weight = termWeight(indexOf(row), term);
      return weight ? [{ row, weight }] : [];
    });
    const rarity = Math.log(1 + rows.length / hits.length);
    for (const { row, weight } of hits) scores.set(row, (scores.get(row) ?? 0) + weight * rarity);
  }
  const named = query.query?.trim();
  const score = (row: Capability) => (row.key === named ? Infinity : (scores.get(row) ?? 0));
  return rows
    .filter(
      (row) =>
        (terms.length === 0 || scores.has(row)) &&
        (query.key === undefined || row.key === query.key) &&
        (query.kind === undefined || row.kind === query.kind) &&
        (query.family === undefined || row.family === query.family) &&
        (!query.actions || doCapabilityKindOf(row.key) !== null) &&
        (query.needs === undefined ||
          row.needs === query.needs ||
          (query.needs === "document" &&
            (row.needs === "project-document" || row.needs === "family-document"))) &&
        (query.mutates === undefined || row.mutates === query.mutates),
    )
    .sort(
      (a, b) =>
        Number(score(b) > score(a)) - Number(score(a) > score(b)) ||
        (query.actions ? actionReady(b) - actionReady(a) : 0) ||
        b.rank - a.rank ||
        Number(a.mutates) - Number(b.mutates) ||
        a.key.localeCompare(b.key),
    )
    .slice(0, query.limit ?? 8);
}

const actionReady = (row: Capability) =>
  Number(!row.availability || row.availability.state === "available");

const stopWords = new Set(
  "a about all am an and any are as at be been but by can could did do does doing for from get give go going got had has have how i if im in into is it its just let like make me my need no not of on one or our out please so some take than that the their them then there these thing this those to too up us use want was we were what when where which who why will with would you your".split(
    " ",
  ),
);

function stem(raw: string) {
  let word = raw;
  if (word.length > 3 && /ie[sd]$/.test(word)) word = `${word.slice(0, -3)}y`;
  else if (word.length > 4 && /(s|x|z|ch|sh)es$/.test(word)) word = word.slice(0, -2);
  else if (word.length > 3 && word.endsWith("s") && !/(ss|us|is)$/.test(word))
    word = word.slice(0, -1);
  const cut = /^(.{3,}?)(ing|ed)$/.exec(word)?.[1];
  if (cut) word = /([^aeioulszd])\1$/.test(cut) ? cut.slice(0, -1) : cut;
  return word.length > 3 && word.endsWith("e") ? word.slice(0, -1) : word;
}

const rawWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const words = (text: string) => rawWords(text).map(stem);

type RowIndex = readonly { weight: number; words: ReadonlySet<string> }[];
const rowIndexes = new WeakMap<Capability, RowIndex>();
const indexOf = (row: Capability) => {
  let index = rowIndexes.get(row);
  if (!index) {
    index = [
      { weight: 5, words: new Set(words(row.title)) },
      { weight: 4, words: new Set((row.finds ?? []).flatMap(words)) },
      { weight: 3, words: new Set(words(row.key)) },
      { weight: 1, words: new Set(words(row.description)) },
    ];
    rowIndexes.set(row, index);
  }
  return index;
};

function termWeight(index: RowIndex, term: string) {
  let best = 0;
  for (const field of index) {
    if (field.weight <= best) break;
    if (field.words.has(term)) best = field.weight;
    else if (term.length > 2 && field.weight / 2 > best)
      for (const word of field.words)
        if (word.startsWith(term)) {
          best = field.weight / 2;
          break;
        }
  }
  return best;
}
