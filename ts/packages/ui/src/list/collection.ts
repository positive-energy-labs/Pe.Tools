/** The one collection: nodes → view under query, sort and closed heads; cursor, selection, landing (SPEC rows 1–7). */
import { useDeferredValue, useMemo, useRef, useState } from "react";

export type Key = string;
export type Node<T> = { key: Key; item: T; children?: readonly Node<T>[]; stick?: "bottom" };
export type Field<T> = {
  id: string;
  label: string;
  of: (item: T) => string | readonly string[];
  kind?: "text" | "number";
};
export type Pill = { field: string; value: string; not?: true }; // value "" is the `empty` operator
export type Query = { words: string; pills: readonly Pill[] };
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
  note?: (item: T) => boolean;
  refused?: (item: T) => string | null;
  subject?: (item: T) => string;
  marks?: (item: T) => Marks;
  keep?: ReadonlySet<Key>;
}
/** The spec's Public surface plus the operations faces drive; faces own no state, so they live here. */
export type Collection<T> = ReturnType<typeof useCollection<T>>;

export const EMPTY: Query = { words: "", pills: [] };
const low = (s: string) => s.toLocaleLowerCase();
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const vals = <T>(f: Field<T> | undefined, item: T) => (f ? [f.of(item)].flat() : []);

/** Subsequence score with a word-start bonus; `at` holds the matched indices `Matched` inks (row 5). */
export function fuzzy(q: string, text: string) {
  const t = low(text);
  const at: number[] = [];
  let score = 0;
  for (const c of low(q).replace(/\s+/g, "")) {
    const j = t.indexOf(c, (at.at(-1) ?? -1) + 1);
    if (j < 0) return null;
    score += j === 0 || /\W/.test(t[j - 1]!) ? 3 : at.at(-1) === j - 1 ? 2 : 1;
    at.push(j);
  }
  return { score, at };
}

const pillOk = (p: Pill) =>
  Object.entries(p).every(([k, v]) => (k === "not" ? v === true : typeof v === "string"));
export const queryCodec = {
  encode: (q: Query) => JSON.stringify({ v: 1, words: q.words, pills: q.pills }),
  decode(s: string): Query | { refused: string } {
    let o: { v?: unknown; words?: string; pills?: Pill[] };
    try {
      o = JSON.parse(s);
    } catch {
      return { refused: "the search address is not JSON" };
    }
    if (o.v !== 1) return { refused: `search version ${String(o.v)} is not supported` };
    if (!(o.pills ?? []).every(pillOk)) return { refused: "a search operator is not supported" };
    return { words: o.words ?? "", pills: o.pills ?? [] };
  },
};

export function useCollection<T>(input: CollectionInput<T>) {
  const { nodes, text, fields = [], mode, note } = input;
  const [query, setLocal] = useState(input.query ?? EMPTY);
  const [seen, setSeen] = useState(input.query);
  if (input.query !== seen) {
    setSeen(input.query);
    setLocal(input.query ?? EMPTY);
  }
  const [sort, setSortLocal] = useState(input.sort ?? null);
  const [closed, setClosed] = useState<ReadonlySet<Key>>(() => new Set(input.closed));
  const [[cursor, col], setAt] = useState<[Key | null, number]>([null, 0]);
  const [landed, setLanded] = useState<Key | null>(null);
  const [own, setOwn] = useState<ReadonlySet<Key>>(new Set());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const bridge = useRef({
    scroll: null as ((i: number) => void) | null,
    pending: null as Key | null,
  }).current;
  const q = useDeferredValue(query); // input echo stays local; filtering runs in a transition (L159)

  const built = useMemo(() => {
    const words = low(q.words).split(/\s+/).filter(Boolean);
    const field = (id: string) => fields.find((f) => f.id === id);
    const score = (item: T, skip?: string) => {
      for (const p of q.pills) {
        const vs = vals(field(p.field), item);
        const hit = p.value ? vs.includes(p.value) : !vs.some(Boolean);
        if (p.field !== skip && field(p.field) && hit === !!p.not) return null;
      }
      if (mode === "fuzzy")
        return words.length ? (fuzzy(words.join(""), text(item))?.score ?? null) : 0;
      const hay = low([text(item), ...fields.flatMap((f) => vals(f, item))].join(" "));
      return words.every((w) => (/^\d+$/.test(w) ? hay.split(/\W+/).includes(w) : hay.includes(w)))
        ? 0
        : null;
    };
    const by = sort ? field(sort.field) : undefined;
    const value = (n: Node<T>) => vals(by, n.item)[0] ?? "";
    const cmp = (a: Node<T>, b: Node<T>) =>
      (sort?.dir === "desc" ? -1 : 1) *
      (by?.kind === "number" ? +value(a) - +value(b) : collator.compare(value(a), value(b)));
    const order = (s: [Node<T>, number | null][]) =>
      mode === "fuzzy" && words.length
        ? s.toSorted((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
        : by
          ? s.toSorted((a, b) => cmp(a[0], b[0]))
          : s;
    const leaves: T[] = [];
    const up = new Map<Key, Key>();
    const active = words.length + q.pills.length > 0;
    const walk = (list: readonly Node<T>[], depth: number, parent?: Key): [Entry<T>[], number] => {
      let out: Entry<T>[] = [];
      let count = 0;
      for (const [node, s] of order(
        list.map((n): [Node<T>, number | null] => [n, n.children ? 0 : score(n.item)]),
      )) {
        if (parent) up.set(node.key, parent);
        if (node.children) {
          const [inner, n] = walk(node.children, depth + 1, node.key);
          const open = !closed.has(node.key);
          if (n || !active)
            out = out.concat([{ kind: "head", node, depth, open, count: n }], open ? inner : []);
          count += n;
        } else if (leaves.push(node.item) && s !== null) {
          out.push({ kind: "row", node, depth });
          count++;
        }
      }
      return [out, count];
    };
    const [view, shown] = walk(nodes, 0);
    const counts = (id: string) => {
      const m = new Map<string, number>();
      for (const item of leaves) {
        const n = score(item, id) === null ? 0 : 1;
        for (const v of vals(field(id), item)) m.set(v, (m.get(v) ?? 0) + n);
      }
      return m;
    };
    const index = new Map(view.map((e, i) => [e.node.key, i]));
    const open = new Set(view.flatMap((e) => (e.kind === "head" && e.open ? [e.node.key] : [])));
    return { view, shown, total: leaves.length, counts, index, open, up };
  }, [nodes, text, fields, mode, q, sort, closed]);

  const { view, index, up } = built;
  const selected = input.selected ?? own;
  const select = (s: ReadonlySet<Key>) => (setOwn(s), input.onSelect?.(s));
  const ok = (e?: Entry<T>) => !!e && (e.kind === "head" || !note?.(e.node.item)); // notes are never cursored (L698)
  const setCursor = (key: Key | null, c = col) => (setAt([key, c]), setLanded(null));
  const toggle = (head: Key) =>
    setClosed((c) => new Set(c.has(head) ? [...c].filter((k) => k !== head) : [...c, head]));
  return {
    ...built,
    cursor,
    col,
    landed,
    query,
    sort,
    selected,
    input,
    bridge,
    setCursor,
    toggle,
    setQuery(next: Query, publish: "now" | "idle") {
      setLocal(next);
      clearTimeout(timer.current);
      if (publish === "now") input.onQuery?.(next, "now");
      else timer.current = setTimeout(() => input.onQuery?.(next, "idle"), 250);
    },
    setSort: (s: Sort | null) => (setSortLocal(s), input.onSort?.(s)),
    reveal(key: Key) {
      const chain = new Set<Key>();
      for (let k = up.get(key); k; k = up.get(k)) chain.add(k);
      setClosed((c) => new Set([...c].filter((k) => !chain.has(k))));
      setLanded(key);
      bridge.pending = key;
    },
    move(delta: number) {
      const [dir, far] = [Math.sign(delta), Math.abs(delta) === Infinity];
      const from = index.get(cursor ?? "") ?? (dir > 0 ? -1 : view.length);
      let j = far
        ? dir > 0
          ? view.length - 1
          : 0
        : Math.max(0, Math.min(view.length - 1, from + delta));
      while (view[j] && !ok(view[j])) j += far ? -dir : dir;
      if (!view[j]) return;
      setCursor(view[j]!.node.key);
      bridge.scroll?.(j);
    },
    enter(from: number) {
      const j = view.findIndex((e, k) => k >= from && ok(e)); // first keyboard focus: no scroll (L77, L972)
      if (j >= 0) setCursor(view[j]!.node.key);
    },
    pick(key: Key, range?: boolean) {
      const e = view[index.get(key) ?? -1];
      if (!ok(e) || input.refused?.(e!.node.item)) return;
      const [a, b] = [index.get(cursor ?? key)!, index.get(key)!].toSorted((x, y) => x - y);
      const span = view.slice(a, b! + 1).map((x) => x.node.key);
      select(new Set(range && input.selection === "many" ? [...selected, ...span] : [key]));
      setCursor(key);
      input.onPick(key);
    },
    flip(key: Key) {
      if (input.selection === "many")
        select(
          new Set(selected.has(key) ? [...selected].filter((k) => k !== key) : [...selected, key]),
        );
    },
  };
}
