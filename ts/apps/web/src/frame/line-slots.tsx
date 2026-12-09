import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { X } from "lucide-react";
import { canonicalRouteInput } from "@pe/agent-contracts";
import { Menu, useCollection, type Node } from "@pe/ui/list";
import { Key } from "@pe/ui/teach";
import { Button } from "@pe/ui/write";
import { glyph } from "./desk/desk";
import { piece } from "./move";
import { useOpenRegisterRow } from "./register-rows";
import { RouteControlsOutlet } from "#/navigation/route-controls";
import { SHELL_REGIONS } from "#/route/teaching";
import { SettingsHelpTrigger } from "#/machine/navigation";
import { useSurfaceHost } from "#/navigation/surface-host";
import { useDeskDoor } from "./desk";
import { useShellLine } from "./line-scope";
import type { Mark, Slot } from "./sentence";
import { FrameCompact, useCaptionOverflow } from "./measure";
import { useWindowChrome } from "#/navigation/window-chrome";
import "./line.css";

export const useLine = useShellLine;
const Edge = createContext<HTMLElement | null>(null);
const Arrived = createContext(false);

export function LineShell({ children }: { children: ReactNode }) {
  const host = useSurfaceHost();
  const compact = useContext(FrameCompact);
  const row = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    surface.current = node;
    setEdge(node);
  }, []);
  const [arrived, setArrived] = useState(false);
  const refusal = useWindowChrome(surface);
  const overflow = useCaptionOverflow(row, host.titlebarArea, compact);
  useEffect(() => setArrived(true), []);
  const words = (
    <div ref={row} data-line="sentence" data-compact={compact || undefined}>
      {children}
    </div>
  );
  return (
    <>
      <div
        ref={attach}
        data-line-shell=""
        data-surface="page"
        // The fixed point of every move, and the find's home: it never flies.
        {...piece("line", { travel: "fade" })}
      >
        <Edge value={edge}>
          <Arrived value={arrived}>
            <nav
              data-teach={SHELL_REGIONS.navigation.id}
              aria-label={SHELL_REGIONS.navigation.label}
              aria-description={SHELL_REGIONS.navigation.purpose}
              className="pe-frame-caption"
              data-overlay={host.overlay}
            >
              {!overflow && words}
              {overflow && <div aria-hidden />}
            </nav>
            {overflow && words}
          </Arrived>
        </Edge>
      </div>
      {refusal && (
        <p role="status" className="px-3 py-1 text-ink-2">
          {refusal}
        </p>
      )}
    </>
  );
}

/** One row of a frame picker: a pick runs `run`; a row with children is a head that opens them. */
export type PickRow = {
  label: string;
  sub?: string;
  meta?: ReactNode;
  trail?: ReactNode;
  run?: () => void;
  refusal?: string | null;
  current?: boolean;
};
type Rows = readonly Node<PickRow>[];
const flat = (rows: Rows): Node<PickRow>[] => rows.flatMap((n) => [n, ...flat(n.children ?? [])]);

/**
 * The frame's pickers on list's `Menu`. `open` has one owner (the line's state, or the plus's), so
 * the popover follows it and a close of the popover (Escape, a click away, a pick) reports back.
 */
export function Picker(p: {
  open: boolean;
  onClose: () => void;
  label: string;
  source: RefObject<HTMLElement | null>;
  rows: Rows;
  search?: boolean;
}) {
  const id = useId();
  const all = flat(p.rows);
  const of = useCollection({
    nodes: p.rows,
    text: (row) => row.label,
    mode: "fuzzy",
    closed: all.filter((n) => n.children).map((n) => n.key),
    refused: (row) => row.refusal ?? null,
    selected: new Set(all.filter((n) => n.item.current).map((n) => n.key)),
    onPick: (key) => all.find((n) => n.key === key)?.item.run?.(),
  });
  useEffect(() => {
    const menu = document.getElementById(id);
    if (!menu || menu.matches(":popover-open") === p.open) return;
    if (p.open) menu.showPopover({ source: p.source.current ?? undefined });
    else menu.hidePopover();
  }, [id, p.open, p.source]);
  return (
    <Menu
      id={id}
      of={of}
      label={p.label}
      search={(p.search ?? all.length > 7) || undefined}
      row={(row) => ({ title: row.label, sub: row.sub, meta: row.meta, trail: row.trail })}
      onClose={() => p.open && p.onClose()}
    />
  );
}

/** A sentence slot's word and its picker; Tab in the picker walks to the next slot. */
function SlotPicker(p: {
  slot: Slot;
  triggerLabel: string;
  label: string;
  rows: Rows;
  search?: boolean;
}) {
  const line = useLine();
  const trigger = useRef<HTMLButtonElement>(null);
  const { slot } = p;
  const open = line.state.picker === slot.name;
  const refusal = line.state.refusal?.slot === slot.name ? line.state.refusal.says : null;
  return (
    <span
      data-word-slot=""
      onKeyDown={(e) => e.key === "Tab" && open && line.step(e.shiftKey) && e.preventDefault()}
    >
      <button
        ref={trigger}
        type="button"
        data-list-trigger="word"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={p.triggerLabel}
        data-popup-open={open || undefined}
        data-derived={slot.state === "derived" ? "" : undefined}
        data-unset={slot.state === "unset" || slot.state === "none" ? "" : undefined}
        data-must={slot.state === "must" ? "" : undefined}
        data-tone={slot.state === "lost" ? "caution" : undefined}
        data-refused={refusal ? "" : undefined}
        className="cursor-pointer"
        onClick={() => (open ? line.close(slot.name) : line.press(slot.name))}
      >
        {slot.word}
      </button>
      {refusal ? (
        <span data-word-refusal="" role="status">
          {refusal}
        </span>
      ) : null}
      <Picker
        open={open}
        onClose={() => line.close(slot.name)}
        label={p.label}
        source={trigger}
        rows={p.rows}
        search={p.search}
      />
    </span>
  );
}

const leaf = (key: string, item: PickRow): Node<PickRow> => ({ key, item });
/** A group head over its rows; an unnamed group is its rows. */
const group = (key: string, label: string, rows: Node<PickRow>[]): Node<PickRow>[] =>
  label && rows.length ? [{ key, item: { label }, children: rows }] : rows;

export function ToolSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const places = line.places.map((place) =>
    leaf(place.tab.id, {
      label: place.name,
      sub: place.context || undefined,
      meta: place.unwritten > 0 ? `${place.unwritten} not written` : undefined,
      current: place.tab.id === line.active,
      run: () => line.select(place.tab),
      trail: (
        <Button
          kind="quiet"
          icon={glyph(X)}
          iconOnly
          label={"Close " + place.name}
          onPress={() => void line.closePlace(place.tab)}
        />
      ),
    }),
  );
  const tools = line.tools.map((tool) =>
    leaf(tool.route, { label: tool.name, run: () => line.openTool(tool.route) }),
  );
  const another = line.canDuplicate
    ? [leaf("another", { label: "Open another Place", run: () => line.duplicate() })]
    : [];
  return (
    <SlotPicker
      slot={slot}
      triggerLabel={"Tool: " + slot.word + "; choose a Place"}
      label="Places and tools"
      rows={[
        ...group("places", "This window", places),
        ...group("tools", "Open a tool", tools),
        ...another,
      ]}
    />
  );
}

export function SubjectSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const subject = line.subject;
  const rows = (subject?.options ?? []).map((option) =>
    leaf(canonicalRouteInput(option.id), {
      label: option.label,
      current: subject?.chosen.includes(canonicalRouteInput(option.id)),
      run: () => subject?.choose(option.id),
    }),
  );
  return (
    <SlotPicker
      slot={slot}
      triggerLabel={"Subject: " + slot.word}
      label={subject ? "Choose a " + subject.noun : "Choose a subject"}
      search
      rows={[
        ...rows,
        leaf("find", {
          label: "Find across the app",
          refusal: rows.length ? null : (subject?.refusal ?? "No subjects available"),
          meta: <Key chord="Mod+Shift+K" />,
          run: () => line.chord("find"),
        }),
      ]}
    />
  );
}

export function DocumentSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const desk = useDeskDoor();
  const grouped = line.revits.length > 1;
  const row = (doc: (typeof line.documents)[number]) =>
    leaf(doc.key, {
      label: doc.title,
      sub:
        [doc.sessionLabel, doc.family ? "family" : null, doc.front ? "in front in Revit" : null]
          .filter(Boolean)
          .join(" · ") || undefined,
      current: doc.here,
      run: () => line.chooseDocument(doc.key),
    });
  const revits = Map.groupBy(line.documents, (doc) => (grouped ? (doc.revit ?? "") : ""));
  return (
    <span
      className="contents"
      data-bound-document={line.bound?.key}
      data-bound-session={line.bound?.session}
    >
      <SlotPicker
        slot={slot}
        triggerLabel={
          slot.state === "must"
            ? slot.word
            : "Document: " + slot.word + "; choose this window's document"
        }
        label="Open documents, this window's first"
        rows={[
          ...[...revits].flatMap(([revit, docs]) => group(`revit:${revit}`, revit, docs.map(row))),
          leaf("open", { label: "Open in Revit…", run: () => desk?.reveal() }),
        ]}
      />
    </span>
  );
}

export function RevitSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  return (
    <SlotPicker
      slot={slot}
      triggerLabel={"Revit: " + slot.word + "; choose a session"}
      label="Running Revits"
      rows={line.revits.map((revit) =>
        leaf(revit.id, {
          label: revit.title,
          sub: revit.label,
          meta: revit.count + " open",
          run: () => line.documentsIn(revit.id),
        }),
      )}
    />
  );
}

export function PageSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  return (
    <SlotPicker
      slot={slot}
      triggerLabel={"Page: " + slot.word + "; choose another page"}
      label="This tool's pages"
      rows={line.stages.map((stage) =>
        leaf(stage.id, {
          label: stage.word,
          current: stage.id === line.stage,
          run: () => line.chooseStage(stage.id),
        }),
      )}
    />
  );
}

export function LineMark({ mark }: { mark: Mark }) {
  const line = useLine();
  const open = useOpenRegisterRow(line.state.find ? line.closeFind : undefined);
  const [drop] = useState(useContext(Arrived));
  const attributes = {
    "data-line-mark": mark.name,
    "data-drop": drop || undefined,
    "data-pulse": "row" in mark ? mark.row.group : undefined,
    "data-seen": ("row" in mark && mark.seen) || undefined,
  };
  if ("count" in mark)
    return (
      <span {...attributes}>
        <span data-count="">{mark.count}</span> {mark.word}
      </span>
    );
  const copy = (
    <>
      {mark.name === "pea" && <i data-lamp="" aria-hidden />}
      <span className="min-w-0 truncate">{mark.word}</span>
    </>
  );
  const row = mark.row;
  return (
    <Button
      {...attributes}
      kind="quiet"
      label={mark.word}
      refusal={row.refusal}
      onPress={() => open(row)}
    >
      {copy}
    </Button>
  );
}

export function Dropped({
  children,
  ...props
}: {
  children: ReactNode;
  "data-join": string;
  "data-shed"?: number;
}) {
  const [drop] = useState(useContext(Arrived));
  return (
    <span {...props} data-drop={drop || undefined}>
      {children}
    </span>
  );
}

export function LineActions() {
  return (
    <div data-line-doors="">
      <RouteControlsOutlet />
      <span id="pe-feedback-cancel" />
      <SettingsHelpTrigger />
    </div>
  );
}
