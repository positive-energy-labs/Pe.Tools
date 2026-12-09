/**
 * Go to a subject: a `Command`-in-`Popover` over every system and the named elements of the read
 * snapshot. Type a name, a family, a size, a system or an element id; picking an element flies the
 * picture there, picking a system adds it beside what is open (kaitpw 2026-11-03: it never
 * replaces). `/` in the picture opens it. Listed: what is open here, every system, and elsewhere
 * only the parts people name by tag (grilles, units); any other element answers its typed id.
 * Listing all eleven thousand elements of a large model cost a 200 ms open (Chadds, 2026-10-23).
 */
import { useCallback, useContext, useMemo, useRef, useState } from "react";
import { elementKey } from "@pe/web-kernel/element-index";
import { SubjectTextContext } from "@pe/kit";
import { useSetHovered } from "@pe/web-kernel/attention";
import { Command, type CommandGroup, type CommandItem } from "@pe/kit/lang/command";
import { useSearchKey } from "@pe/kit/lang/list";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { TooltipHint } from "@pe/kit/lang/tooltip";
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
type RowItem = CommandItem & { item: Item };
type Element = DuctSnapshot["nodes"][number] | DuctSnapshot["segments"][number];

const HERE = "Open here";
const ELSEWHERE = "Elsewhere";
const SYSTEMS = "Systems";
const GROUPS = [HERE, SYSTEMS, ELSEWHERE] as const;

/** Its own system, else the first of the network it sits in. */
const systemOf = (snapshot: DuctSnapshot, e: Element) =>
  e.systemName || snapshot.groups.find((g) => g.id === e.groupId)?.systemNames[0] || NO_SYSTEM;

function itemsOf(
  snapshot: DuctSnapshot,
  here: ReadonlySet<number>,
  opens: (system: string) => boolean,
  nameOf: (id: number) => string,
): Item[] {
  const tagged = (e: Element) =>
    here.has(e.id) || ("kind" in e && (e.kind === "terminal" || e.kind === "equipment"));
  const elements = [...snapshot.nodes, ...snapshot.segments].filter(tagged).map((e): Item => {
    const into = systemOf(snapshot, e);
    const kind = ("size" in e ? [e.type, e.size] : [e.family, e.type]).filter(Boolean).join(" · ");
    return {
      key: `e${e.id}`,
      system: into,
      id: e.id,
      uniqueId: e.uniqueId,
      name: nameOf(e.id),
      detail: `${kind} ${into} ${"category" in e ? (e.category ?? "") : "duct"}`,
      group: here.has(e.id) ? HERE : ELSEWHERE,
      meta: here.has(e.id) ? kind : `${kind} · ${into}`,
    };
  });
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

function toRow(item: Item): RowItem {
  return {
    value: item.key,
    label: item.name,
    meta: item.meta,
    revit: typeof item.id === "number" ? [item.id] : undefined,
    uniqueIds: item.uniqueId == null ? undefined : [item.uniqueId],
    item,
  };
}

export function GoToSubject({
  snapshot,
  here,
  opens,
  nameOf,
  onGo,
}: {
  snapshot: DuctSnapshot;
  /** The elements open here: listed first. */
  here: ReadonlySet<number>;
  /** Whether picking this system opens anything; a system that opens nothing is not listed. */
  opens: (system: string) => boolean;
  nameOf: (id: number) => string;
  onGo: (target: GoTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const trigger = useRef<SVGSVGElement>(null);
  const scope = useContext(SubjectTextContext);
  const setHover = useSetHovered();

  const preview = useCallback(
    (item: Item | null) => {
      if (scope && (item === null || typeof item.id === "number")) {
        setHover(
          item?.uniqueId != null ? { doc: scope.doc, key: elementKey(item.uniqueId) } : null,
        );
      }
    },
    [setHover, scope],
  );

  useSearchKey({
    region: () =>
      trigger.current?.closest<HTMLElement>("[data-slot=pane]") ??
      trigger.current?.parentElement ??
      null,
    focus: () => setOpen(true),
  });

  const items = useMemo(
    () => (open ? itemsOf(snapshot, here, opens, nameOf) : []),
    [open, snapshot, here, opens, nameOf],
  );

  const resolveId = useCallback(
    (text: string): Item | null => {
      const id = Number(text.trim());
      const e = Number.isSafeInteger(id)
        ? (snapshot.nodes.find((n) => n.id === id) ?? snapshot.segments.find((s) => s.id === id))
        : undefined;
      return e
        ? {
            key: `e${e.id}`,
            system: systemOf(snapshot, e),
            id: e.id,
            uniqueId: e.uniqueId,
            name: nameOf(e.id),
            detail: "",
            group: ELSEWHERE,
            meta: "",
          }
        : null;
    },
    [snapshot, nameOf],
  );

  const groups = useMemo<CommandGroup<RowItem>[]>(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matched = words.length
      ? items.filter((item) => {
          const hay = `${item.name} ${item.detail} ${item.id ?? ""}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        })
      : items;
    const grouped: CommandGroup<RowItem>[] = GROUPS.map((group) => ({
      key: group,
      label: group,
      items: matched
        .filter((i) => i.group === group)
        .slice(0, 8)
        .map(toRow),
    })).filter((g) => g.items.length > 0);

    if (grouped.length === 0 && query.trim()) {
      const resolved = resolveId(query);
      if (resolved) {
        grouped.push({
          key: "resolved",
          label: "By id",
          items: [toRow(resolved)],
        });
      }
    }
    return grouped;
  }, [items, query, resolveId]);

  const close = () => {
    setOpen(false);
    setQuery("");
    preview(null);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          preview(null);
        }
      }}
    >
      <TooltipHint content="Go to a subject · /">
        <PopoverTrigger
          aria-haspopup="listbox"
          aria-label="go to a subject"
          className="inline-flex size-(--item-h) shrink-0 cursor-pointer items-center justify-center text-ink-2 data-popup-open:text-ink [&>svg]:size-[1.2em]"
        >
          <svg
            ref={trigger}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            aria-hidden
          >
            <circle cx={7} cy={7} r={4.5} />
            <path d="m10.5 10.5 3 3" strokeLinecap="round" />
          </svg>
        </PopoverTrigger>
      </TooltipHint>
      <PopoverContent
        aria-label="go to a subject"
        className="flex w-[min(28rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<RowItem>
          label="go to a subject"
          placeholder="name or id"
          autoFocus
          maxHeight="24rem"
          query={query}
          onQueryChange={setQuery}
          groups={groups}
          empty={items.length === 0 ? "nothing read yet" : "no subject matches"}
          onActiveChange={(row) => preview(row?.item ?? null)}
          onEscape={close}
          onPick={(row) => {
            onGo(row.item);
            close();
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
