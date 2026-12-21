import { useId, useMemo, useRef, useState } from "react";
import { EMPTY, Menu, useCollection, type Node, type Query } from "@pe/ui/list";
import { Button, useKeys } from "@pe/ui/write";
import { elementKey } from "@pe/web-kernel/element-index";
import { NO_SYSTEM, systemsOf } from "@pe/ducts-domain/system-scope";
import type { DuctSnapshot } from "@pe/ducts-domain/types";

export type GoTarget = { system: string; id: number | null };
type Item = GoTarget & {
  uniqueId?: string | null;
  key: string;
  name: string;
  detail: string;
  group: string;
  meta: string;
};
type Element = DuctSnapshot["nodes"][number] | DuctSnapshot["segments"][number];

const HERE = "Open here";
const ELSEWHERE = "Elsewhere";
const SYSTEMS = "Systems";
const BY_ID = "By id";
const GROUPS = [HERE, SYSTEMS, ELSEWHERE, BY_ID] as const;

const systemOf = (snapshot: DuctSnapshot, e: Element) =>
  e.systemName || snapshot.groups.find((g) => g.id === e.groupId)?.systemNames[0] || NO_SYSTEM;

function itemOf(
  snapshot: DuctSnapshot,
  e: Element,
  nameOf: (id: number) => string,
  open: boolean,
): Item {
  const into = systemOf(snapshot, e);
  const kind = ("size" in e ? [e.type, e.size] : [e.family, e.type]).filter(Boolean).join(" · ");
  return {
    key: `e${e.id}`,
    system: into,
    id: e.id,
    uniqueId: e.uniqueId,
    name: nameOf(e.id),
    detail: `${kind} ${into} ${"category" in e ? (e.category ?? "") : "duct"}`,
    group: open ? HERE : ELSEWHERE,
    meta: open ? kind : `${kind} · ${into}`,
  };
}

function itemsOf(
  snapshot: DuctSnapshot,
  here: ReadonlySet<number>,
  opens: (system: string) => boolean,
  nameOf: (id: number) => string,
): Item[] {
  const tagged = (e: Element) =>
    here.has(e.id) || ("kind" in e && (e.kind === "terminal" || e.kind === "equipment"));
  const elements = [...snapshot.nodes, ...snapshot.segments]
    .filter(tagged)
    .map((e) => itemOf(snapshot, e, nameOf, here.has(e.id)));
  const systems = systemsOf(snapshot)
    .filter((s) => opens(s.name))
    .map(
      (s): Item => ({
        key: `s${s.name}`,
        system: s.name,
        id: null,
        name: s.name,
        detail: s.classification ?? "",
        group: SYSTEMS,
        meta: s.classification ?? "",
      }),
    );
  return [...elements, ...systems];
}

export function GoToSubject({
  snapshot,
  here,
  opens,
  nameOf,
  onGo,
}: {
  snapshot: DuctSnapshot;
  here: ReadonlySet<number>;
  opens: (system: string) => boolean;
  nameOf: (id: number) => string;
  onGo: (target: GoTarget) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<Query>(EMPTY);
  const pane = useRef<HTMLElement>(null);
  useKeys(
    [
      {
        chord: "/",
        label: "go to a subject",
        run: () => {
          setOpen(true);
          const source = document.querySelector<HTMLElement>(`[commandfor="${id}"]`)!;
          document.getElementById(id)?.showPopover({ source });
        },
      },
    ],
    pane,
  );
  const items = useMemo(
    () => (open ? itemsOf(snapshot, here, opens, nameOf) : []),
    [open, snapshot, here, opens, nameOf],
  );
  const typed = Number(query.keywords.trim());
  const e = Number.isSafeInteger(typed)
    ? [...snapshot.nodes, ...snapshot.segments].find((x) => x.id === typed)
    : undefined;
  const byId: Item | null =
    e && !items.some((i) => i.id === e.id)
      ? { ...itemOf(snapshot, e, nameOf, false), group: BY_ID, meta: "" }
      : null;
  const nodes = useMemo(
    () =>
      GROUPS.flatMap((group): Node<Item>[] => {
        const children = [...items, ...(byId ? [byId] : [])]
          .filter((i) => i.group === group)
          .map((item) => ({ key: item.key, item }));
        const head = { key: group, system: "", id: null, name: group, detail: "", group, meta: "" };
        return children.length ? [{ key: group, item: head, children }] : [];
      }),
    [items, byId?.key],
  );
  const of = useCollection({
    nodes,
    text: (i) => `${i.name} ${i.detail} ${i.id ?? ""}`,
    query,
    onQuery: setQuery,
    subject: (i) => (i.uniqueId ? elementKey(i.uniqueId) : undefined)!,
    onPick: (key) => {
      const item = [...items, byId].find((i) => i?.key === key);
      if (item) onGo(item);
    },
  });
  return (
    <span
      className="contents"
      ref={(el) => void (pane.current = el?.closest<HTMLElement>(".pe-pane") ?? null)}
    >
      <Menu
        id={id}
        of={of}
        label="go to a subject"
        search
        row={(i) => ({ title: i.name, meta: i.meta })}
        onClose={() => (setOpen(false), setQuery(EMPTY))}
        trigger={(t) => (
          <Button
            {...t}
            kind="quiet"
            iconOnly
            label="go to a subject"
            hint="Go to a subject · /"
            aria-haspopup="listbox"
            onPress={() => setOpen(true)}
            icon={
              <svg
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.6}
                aria-hidden
                className="size-4"
              >
                <circle cx={7} cy={7} r={4.5} />
                <path d="m10.5 10.5 3 3" strokeLinecap="round" />
              </svg>
            }
          />
        )}
      />
    </span>
  );
}
