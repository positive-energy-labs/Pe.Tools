/** The one collection: nodes → view under query, sort and closed heads; cursor, selection, landing (SPEC rows 1–7). */
import { useDeferredValue, useMemo, useRef, useState } from "react";

export type Key = string;
export type Node<T> = { key: Key; item: T; children?: readonly Node<T>[] };
export type Field<T> = {
  id: string;
  label: string;
  of: (item: T) => string | readonly string[];
  kind?: "text" | "number";
};
/** The search address as `@pe/agent-contracts` list-search shapes it, so the app passes it through unchanged. */
export type Query = {
  v: number;
  keywords: string;
  pills: readonly { field: string; op: string; value: string }[];
};
export type Sort = { field: string; dir: "asc" | "desc" };
export type Marks = { damage?: string | null; hit?: boolean; weight?: number }; // projection input: item data only
export type Entry<T> =
  | { kind: "head"; node: Node<T>; depth: number; open: boolean; count: number }
  | { kind: "row"; node: Node<T>; depth: number };
export interface CollectionInput<T> {
  nodes: readonly Node<T>[];
  text: (item: T) => string;
  fields?: readonly Field<T>[];
  mode?: "words" | "fuzzy"; // fuzzy: palette, pickers
  query?: Query;
  onQuery?: (q: Query, publish: "now" | "idle") => void; // omitted = local
  sort?: Sort | null;
  onSort?: (s: Sort | null) => void;
  selection?: "one" | "many";
  selected?: ReadonlySet<Key>;
  onSelect?: (keys: ReadonlySet<Key>) => void;
  onPick: (key: Key) => void; // Enter or click on a non-refused row
  closed?: Iterable<Key>; // heads closed at mount
  refused?: (item: T) => string | null;
  subject?: (item: T) => string;
  marks?: (item: T) => Marks;
  keep?: ReadonlySet<Key>;
}
/** The spec's Public surface plus the operations faces drive; faces own no state, so they live here. */
export type Collection<T> = ReturnType<typeof useCollection<T>>;

export const EMPTY: Query = { v: 1, keywords: "", pills: [] };
const low = (s: string) => s.toLocaleLowerCase();
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const vals = <T>(f: Field<T> | undefined, item: T) => (f ? [f.of(item)].flat() : []);
const xor = (s: ReadonlySet<Key>, k: Key) =>
  new Set(s.has(k) ? [...s].filter((x) => x !== k) : [...s, k]);

/** Subsequence score with a word-start bonus; `at` holds the matched indices `Matched` inks (row 5). */
export function fuzzy(q: string, text: string) {
  const [t, at] = [low(text), [] as number[]];
  let score = 0;
  for (const c of low(q).replace(/\s+/g, "")) {
    const j = t.indexOf(c, (at.at(-1) ?? -1) + 1);
    if (j < 0) return null;
    score += j === 0 || /\W/.test(t[j - 1]!) ? 3 : at.at(-1) === j - 1 ? 2 : 1;
    at.push(j);
  }
  return { score, at };
}

export function useCollection<T>(input: CollectionInput<T>) {
  const { nodes, text, fields = [], mode } = input;
  // Local echo of the query, valid while `input.query` is the one it was typed over.
  const [[base, local], setLocal] = useState([input.query, input.query ?? EMPTY]);
  const query = base === input.query ? local : (input.query ?? EMPTY);
  const [sort, setSortLocal] = useState(input.sort ?? null);
  const [closed, setClosed] = useState<ReadonlySet<Key>>(() => new Set(input.closed));
  const [at, setAt] = useState({ cursor: null as Key | null, landed: null as Key | null });
  const [own, setOwn] = useState<ReadonlySet<Key>>(new Set());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const goal = useRef<Key | null>(null); // a named move's target; the body scrolls to it once (N4)
  const q = useDeferredValue(query); // input echo stays local; filtering runs in a transition (L159)

  const built = useMemo(() => {
    const words = low(q.keywords).split(/\s+/).filter(Boolean);
    const field = (id: string) => fields.find((f) => f.id === id);
    const score = (item: T) => {
      // A pill on an undeclared field is ignored (the address may carry another view's pill); on a
      // declared field it is an equality, and any other operator matches nothing (never broadens).
      const hit = ({ field: id, op, value }: Query["pills"][number]) =>
        !field(id) || (op === "=" && vals(field(id), item).includes(value));
      if (!q.pills.every(hit)) return null;
      if (mode === "fuzzy")
        return words.length ? (fuzzy(words.join(""), text(item))?.score ?? null) : 0;
      const hay = low([text(item), ...fields.flatMap((f) => vals(f, item))].join(" "));
      const has = (w: string) => (/^\d+$/.test(w) ? hay.split(/\W+/).includes(w) : hay.includes(w));
      return words.every(has) ? 0 : null;
    };
    const by = sort ? field(sort.field) : undefined;
    const value = (n: Node<T>) => vals(by, n.item)[0] ?? "";
    type Scored = readonly [Node<T>, number | null];
    const order = ([a, x]: Scored, [b, y]: Scored) =>
      mode === "fuzzy" && words.length
        ? (y ?? 0) - (x ?? 0)
        : !by
          ? 0 // toSorted is stable, so no sort keeps node order
          : (sort?.dir === "desc" ? -1 : 1) *
            (by.kind === "number" ? +value(a) - +value(b) : collator.compare(value(a), value(b)));
    let total = 0;
    const up = new Map<Key, Key>();
    const active = words.length + q.pills.length > 0;
    const walk = (list: readonly Node<T>[], depth: number, parent?: Key): [Entry<T>[], number] => {
      let [out, count] = [[] as Entry<T>[], 0];
      const scored = list.map((n): Scored => [n, score(n.item)]); // a head's own label is searched too
      for (const [node, s] of scored.toSorted(order)) {
        if (parent) up.set(node.key, parent);
        if (node.children) {
          const [inner, n] = walk(node.children, depth + 1, node.key);
          const open = !closed.has(node.key);
          if (n || !active || s !== null)
            out = out.concat([{ kind: "head", node, depth, open, count: n }], open ? inner : []);
          count += n;
        } else if (++total && s !== null) {
          out.push({ kind: "row", node, depth });
          count++;
        }
      }
      return [out, count];
    };
    const [view, shown] = walk(nodes, 0);
    const index = new Map(view.map((e, i) => [e.node.key, i]));
    const open = new Set(view.flatMap((e) => (e.kind === "head" && e.open ? [e.node.key] : [])));
    const deep = Math.max(0, ...view.map((e) => e.depth)); // how many heads can stack stuck
    return { view, shown, total, index, open, up, deep };
  }, [nodes, text, fields, mode, q, sort, closed]);

  const { view, index, up } = built;
  const selected = input.selected ?? own;
  const select = (s: ReadonlySet<Key>) => (setOwn(s), input.onSelect?.(s));
  /** Any gesture clears the landing. */
  const setCursor = (key: Key | null) => setAt({ cursor: key, landed: null });
  const many = input.selection === "many";
  return {
    ...built,
    ...at,
    query,
    sort,
    selected,
    input,
    goal,
    setCursor,
    toggle: (head: Key) => setClosed((c) => xor(c, head)),
    setQuery(next: Query, publish: "now" | "idle") {
      setLocal([input.query, next]);
      clearTimeout(timer.current);
      if (publish === "now") input.onQuery?.(next, "now");
      else timer.current = setTimeout(() => input.onQuery?.(next, "idle"), 250);
    },
    setSort: (s: Sort | null) => (setSortLocal(s), input.onSort?.(s)),
    reveal(key: Key) {
      const chain = new Set<Key>();
      for (let k = up.get(key); k; k = up.get(k)) chain.add(k);
      setClosed((c) => new Set([...c].filter((k) => !chain.has(k))));
      setAt((a) => ({ ...a, landed: key }));
      goal.current = key;
    },
    move(delta: number) {
      const from = index.get(at.cursor ?? "") ?? (delta > 0 ? -1 : view.length);
      const e = view[Math.max(0, Math.min(view.length - 1, from + delta))];
      if (!e) return;
      setCursor(e.node.key);
      goal.current = e.node.key;
    },
    pick(key: Key, range?: boolean) {
      const e = view[index.get(key) ?? -1];
      if (!e || input.refused?.(e.node.item)) return;
      const [a, b] = [index.get(at.cursor ?? key)!, index.get(key)!].toSorted((x, y) => x - y);
      const span = view.slice(a, b! + 1).map((x) => x.node.key);
      select(new Set(range && many ? [...selected, ...span] : [key]));
      setCursor(key);
      input.onPick(key);
    },
    flip: (key: Key) => many && select(xor(selected, key)),
  };
}
