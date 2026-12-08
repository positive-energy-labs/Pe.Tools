/**
 * ONE FIND, shared by the frame's find (find.tsx) and the bare `/find` page Pe.App pre-warms in its
 * overlay (frozen wire, one-surface-20261208). It keeps every bit of state in memory: the overlay
 * drops `pe.op` from any URL but exactly `/find`.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import { Button } from "@pe/kit/lang/button";
import { Command } from "@pe/kit/lang/command";
import { EmptyState } from "@pe/kit/lang/empty";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { findOp, findPage, runOp, type FindOp } from "./run-op";

/** One Find's four Revit groups, each a plain facet chip. */
const FACETS = ["Commands", "Views", "Families", "Elements"] as const;
const groups = [
  "Link",
  "Waiting on you",
  "Recent views",
  ...FACETS,
  "Subject",
  "Actions",
  "Places",
  "Tools",
  "Documents",
  "Pea",
  "Desk and session",
];
export type FindRow = {
  key: string;
  group: string;
  title: string;
  sub?: string | null;
  aside?: string;
  /** A state mark drawn where `aside` would be. */
  mark?: ReactNode;
  words?: string;
  near?: number;
  refusal?: string | null;
} & ({ open(): void; op?: never } | { op: FindOp; open?: never });

/**
 * The bare `/find` page Pe.App pre-warms in its overlay (frozen wire, one-surface-20261208). All
 * state stays in memory: the overlay drops `pe.op` from any URL but exactly `/find`.
 */
const findShow = z.object({
  kind: z.literal("pe.find.show"),
  seq: z.number(),
  docKey: z.string().nullable(),
});

export function BareFind() {
  const [shown, setShown] = useState<{ seq: number; docKey: string | null }>({
    seq: 0,
    docKey: null,
  });
  const [query, setQuery] = useState("");
  useEffect(() => {
    const page = findPage();
    if (!page) return;
    const hear = ({ data }: { data: unknown }) => {
      const show = findShow.safeParse(data);
      if (!show.success) return;
      setQuery("");
      setShown(show.data);
    };
    page.addEventListener("message", hear);
    page.postMessage({ kind: "pe.find.ready" });
    return () => page.removeEventListener("message", hear);
  }, []);
  return (
    <main className="flex h-dvh min-h-0 flex-col bg-(--pe-page) p-1">
      <OneFind
        label="Find in Revit"
        placeholder="Find a command, view, family, or element"
        docKey={shown.docKey}
        show={shown.seq}
        query={query}
        onQuery={setQuery}
        onEscape={() => findPage()?.postMessage({ kind: "pe.focus-return" })}
        // In Revit the overlay already closed on admission; a browser tab stays.
        onDone={() => {}}
      />
    </main>
  );
}

/**
 * ONE FIND: the command list over the caller's rows plus Revit's Commands, Views, Families and
 * Elements. Empty query shows recent views; a facet chip narrows to its groups. Enter on a Revit row
 * runs its verb through `runOp`; a refusal stays on the sheet.
 */
export function OneFind(props: {
  label: string;
  placeholder: string;
  docKey: string | null;
  rows?: readonly FindRow[];
  /** False keeps the caller's rows as given (a pasted link). */
  ranked?: boolean;
  /** Bumped on every show: clears facets and the last refusal, and selects the field. */
  show: number;
  query: string;
  onQuery: (query: string) => void;
  onEscape: () => void;
  onDone: () => void;
}) {
  const { docKey, query, show } = props;
  const text = query.trim();
  const [facets, setFacets] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<FindNotice | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setFacets(new Set());
    setNotice(null);
    const input = box.current?.querySelector("input");
    input?.focus({ preventScroll: true });
    input?.select();
  }, [show]);
  const revit = useRevitRows(docKey, show, text);
  const narrowed = (rows: readonly FindRow[]) =>
    facets.size ? rows.filter((row) => facets.has(row.group)) : rows;
  const rows =
    props.ranked === false
      ? (props.rows ?? [])
      : rank(
          narrowed([...(props.rows ?? []), ...(text || facets.size ? revit.all : revit.recent)]),
          text,
        );
  const cap = text ? 8 : 5;
  const said = notice ?? revit.notice;
  const pick = async (row: FindRow) => {
    if (row.open) return row.open();
    const outcome = await row.op(docKey);
    switch (outcome.outcome) {
      case "ok":
        props.onDone();
        return;
      case "refused":
        setNotice({ kind: "refused", message: outcome.error.message });
        return;
      case "failed":
      case "unknown":
        setNotice({ kind: "error", message: outcome.error.message });
        return;
    }
  };
  return (
    <div
      ref={box}
      className="flex min-h-0 flex-col gap-1"
      // The list handles its own Escape; this one is for a facet chip holding focus.
      onKeyDown={(event) => event.key === "Escape" && props.onEscape()}
    >
      <Command<FindRow & { value: string; label: string }>
        label={props.label}
        placeholder={props.placeholder}
        query={query}
        onQueryChange={(value) => {
          props.onQuery(value);
          setNotice(null);
        }}
        onEscape={props.onEscape}
        onPick={(row) => void pick(row)}
        empty={
          <EmptyState
            story={text ? "filter" : "scope"}
            exit={text ? "Try fewer words" : "Type to find"}
          >
            {text ? `Nothing matches “${text}”` : "Nothing to open"}
          </EmptyState>
        }
        groups={groups.map((group) => ({
          key: group,
          label: group === "Link" ? "" : group,
          items: rows
            .filter((row) => row.group === group)
            .slice(0, cap)
            .map((row) => ({
              ...row,
              value: row.key,
              label: row.title,
              aside: row.sub ?? undefined,
              meta:
                row.mark ??
                (row.aside?.startsWith("Ctrl+") ? <KeyHint>{row.aside}</KeyHint> : row.aside),
            })),
        }))}
      />
      {said && <OutcomeLine kind={said.kind} label={said.message} />}
      <div className="flex flex-wrap items-center gap-1 px-1" role="group" aria-label="Show only">
        {FACETS.map((facet) => (
          <Button
            key={facet}
            kind="quiet"
            label={`Show only ${facet}`}
            pressed={facets.has(facet)}
            onClick={() =>
              setFacets((on) => {
                const next = new Set(on);
                if (!next.delete(facet)) next.add(facet);
                return next;
              })
            }
          >
            {facet}
          </Button>
        ))}
        <span className="ml-auto t-small text-ink-2">
          <KeyHint>Enter</KeyHint> opens · <KeyHint>Esc</KeyHint> closes
        </span>
      </div>
    </div>
  );
}

/**
 * Revit's rows for one document: the catalog snapshot once per document (cached by `docKey` across
 * mount/unmount so reopening browser Find avoids repeat catalog fetches — W1-P1), recent views on
 * every show, elements per query. Without a document there are none.
 */
type FindNotice = { kind: "refused" | "error"; message: string };
type SnapshotRows = { doc: string; rows: FindRow[]; notice: FindNotice | null };
const snapshotCache = new Map<string, SnapshotRows>();
const snapshotFlight = new Map<string, Promise<SnapshotRows>>();

export function clearFindSnapshotCache() {
  snapshotCache.clear();
  snapshotFlight.clear();
}

function cachedSnapshot(doc: string): Promise<SnapshotRows> {
  const hit = snapshotCache.get(doc);
  if (hit) return Promise.resolve(hit);
  const active = snapshotFlight.get(doc);
  if (active) return active;
  const flight = readSnapshot(doc)
    .then((next) => {
      if (!next.notice) {
        if (snapshotCache.size >= 16) {
          const oldest = snapshotCache.keys().next().value;
          if (oldest !== undefined) snapshotCache.delete(oldest);
        }
        snapshotCache.set(doc, next);
      }
      return next;
    })
    .finally(() => {
      snapshotFlight.delete(doc);
    });
  snapshotFlight.set(doc, flight);
  return flight;
}

function useRevitRows(docKey: string | null, show: number, text: string) {
  type Rows = { doc: string; text?: string; rows: FindRow[]; notice?: FindNotice | null };
  const [snapshot, setSnapshot] = useState<Rows | null>(() =>
    docKey ? (snapshotCache.get(docKey) ?? null) : null,
  );
  const [recent, setRecent] = useState<Rows | null>(null);
  const [elements, setElements] = useState<Rows | null>(null);
  useEffect(
    () =>
      guarded((live) => {
        if (!docKey) return;
        const hit = snapshotCache.get(docKey);
        if (hit) {
          setSnapshot(hit);
          return;
        }
        void cachedSnapshot(docKey).then((next) => live() && setSnapshot(next));
      }),
    [docKey],
  );
  useEffect(
    () =>
      guarded(
        (live) => docKey && void readRecent(docKey).then((next) => live() && setRecent(next)),
      ),
    [docKey, show],
  );
  useEffect(
    () =>
      guarded((live) =>
        // A pause between keys sends one search, not one per key.
        setTimeout(
          () =>
            docKey &&
            text.length > 1 &&
            live() &&
            void readElements(docKey, text).then((next) => live() && setElements(next)),
          150,
        ),
      ),
    [docKey, text],
  );
  const mine = (rows: Rows | null) => (rows?.doc === docKey ? rows : null);
  return {
    all: [
      ...(mine(snapshot)?.rows ?? []),
      ...(elements?.doc === docKey && elements.text === text ? elements.rows : []),
    ],
    recent: mine(recent)?.rows ?? [],
    notice: mine(snapshot)?.notice ?? null,
  };
}

/** An effect body that can tell whether it is still current; its cleanup retires it. */
function guarded(run: (live: () => boolean) => unknown) {
  let on = true;
  run(() => on);
  return () => {
    on = false;
  };
}

async function readSnapshot(doc: string): Promise<SnapshotRows> {
  const [commands, browser, families] = await Promise.all([
    runOp("revit.read.commands.list", {}, doc),
    runOp("revit.catalog.project-browser", { view: "Items", budget: { maxEntries: 5000 } }, doc),
    runOp(
      "revit.catalog.loaded-families",
      { projection: { view: "Full" }, budget: { maxEntries: 5000 } },
      doc,
    ),
  ]);
  const failed = [commands, browser, families].find((read) => !read.ok);
  return {
    doc,
    notice:
      failed && !failed.ok
        ? {
            kind: failed.outcome === "refused" ? "refused" : "error",
            message: failed.error.message,
          }
        : null,
    rows: [
      ...(commands.ok ? commands.result.rows : []).map(
        (row): FindRow => ({
          key: `command:${row.id}`,
          group: "Commands",
          title: row.title,
          sub: row.path,
          aside: row.shortcut ?? undefined,
          words: "command",
          op: findOp("revit.apply.command.execute", { commandId: row.id }),
        }),
      ),
      ...(browser.ok ? browser.result.items : []).flatMap(
        ({ handle: { elementId, label }, browserPath }) =>
          elementId ? [viewRow("Views", elementId, label, browserPath.pathLabel)] : [],
      ),
      ...(families.ok ? families.result.families : []).flatMap((family) =>
        family.types.map(
          (type): FindRow => ({
            key: `family:${type.typeId}`,
            group: "Families",
            title: `${family.familyName}: ${type.typeName}`,
            sub: family.categoryName,
            words: "family type place",
            op: findOp("revit.apply.family.place", { symbolId: type.typeId }),
          }),
        ),
      ),
    ],
  };
}

async function readRecent(doc: string) {
  const read = await runOp("revit.context.recent-views", {}, doc);
  const views = read.ok ? read.result.views : [];
  return {
    doc,
    rows: views.map((view) => viewRow("Recent views", view.viewId, view.title, view.viewType)),
  };
}

async function readElements(doc: string, text: string) {
  const read = await runOp(
    "revit.resolve.references",
    {
      referenceText: text,
      handleKinds: ["Element"],
      maxResults: 8,
      compact: true,
    },
    doc,
  );
  const rows = (read.ok ? read.result.candidates : []).flatMap(({ handle, label }): FindRow[] =>
    handle.elementId
      ? [
          {
            key: `element:${handle.elementId}`,
            group: "Elements",
            title: label,
            sub: handle.categoryName,
            words: "element select",
            op: findOp("revit.context.navigate", { elementIds: [handle.elementId] }),
          },
        ]
      : [],
  );
  return { doc, text, rows };
}

const viewRow = (group: string, viewId: number, title: string, sub: string): FindRow => ({
  key: `${group}:${viewId}`,
  group,
  title,
  sub,
  words: "view sheet schedule open",
  op: findOp("revit.context.navigate", { viewId }),
});

/** Require every query word. A title prefix leads, followed by word starts, then infixes. */
function rank(rows: readonly FindRow[], text: string) {
  const query = text.toLowerCase().split(/\s+/).filter(Boolean);
  return rows
    .flatMap((row) => {
      const title = row.title.toLowerCase();
      const words = [title, row.sub, row.words, row.group].join(" ").toLowerCase();
      const scores = query.map((word) =>
        title.startsWith(word)
          ? 8
          : title.split(/\W+/).some((part) => part.startsWith(word))
            ? 6
            : words.split(/\W+/).some((part) => part.startsWith(word))
              ? 4
              : words.includes(word)
                ? 1
                : 0,
      );
      return scores.includes(0)
        ? []
        : [{ row, score: scores.reduce<number>((sum, score) => sum + score, 0) }];
    })
    .sort((a, b) => (query.length ? b.score - a.score : 0) || (b.row.near ?? 0) - (a.row.near ?? 0))
    .map(({ row }) => row);
}
