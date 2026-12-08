import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { canonicalRouteInput } from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { Command, type CommandGroup, type CommandItem } from "@pe/kit/lang/command";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { piece } from "@pe/kit/lang/pane";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { RecordedSourceChip } from "#/machine/devices";
import { useOpenRegisterRow } from "./register-rows";
import { RouteControlsOutlet } from "#/navigation/route-controls";
import { SettingsHelpTrigger } from "#/machine/navigation";
import { useSurfaceHost } from "#/navigation/surface-host";
import { useDeskDoor } from "#/shell/desk";
import { useShellLine } from "#/shell/line-scope";
import type { Mark, Slot } from "#/shell/sentence";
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
              aria-label="Where this window works"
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

function SlotPicker<T extends CommandItem>({
  slot,
  triggerLabel,
  label,
  groups,
  searchable,
  empty,
  header,
  footer,
  onPick,
}: {
  slot: Slot;
  triggerLabel: string;
  label: string;
  groups: readonly CommandGroup<T>[];
  searchable?: boolean;
  empty: ReactNode;
  header?: ReactNode;
  footer?: ReactNode;
  onPick: (item: T) => void;
}) {
  const line = useLine();
  const edge = useContext(Edge);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const open = line.state.picker === slot.name;
  const refusal = line.state.refusal?.slot === slot.name ? line.state.refusal.says : null;
  const setOpen = (next: boolean) => (next ? line.press(slot.name) : line.close(slot.name));
  const hangOffset = edge
    ? () =>
        edge.getBoundingClientRect().bottom -
        (triggerRef.current?.getBoundingClientRect().bottom ?? 0) -
        1
    : undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <span data-word-slot="">
        <PopoverTrigger
          ref={triggerRef}
          data-list-trigger="word"
          aria-haspopup="listbox"
          aria-label={triggerLabel}
          data-derived={slot.state === "derived" ? "" : undefined}
          data-unset={slot.state === "unset" || slot.state === "none" ? "" : undefined}
          data-must={slot.state === "must" ? "" : undefined}
          data-tone={slot.state === "lost" ? "caution" : undefined}
          data-refused={refusal ? "" : undefined}
          className="cursor-pointer disabled:cursor-not-allowed disabled:text-ink-2"
        >
          {slot.word}
        </PopoverTrigger>
        {refusal ? (
          <span data-word-refusal="" role="status">
            {refusal}
          </span>
        ) : null}
      </span>
      <PopoverContent
        aria-label={label}
        sideOffset={hangOffset}
        data-hang={edge ? "" : undefined}
        className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
      >
        <Command<T>
          label={label}
          searchable={searchable ?? groups.reduce((n, g) => n + g.items.length, 0) > 7}
          autoFocus
          header={header}
          groups={groups}
          empty={empty}
          footer={footer}
          onEscape={() => setOpen(false)}
          onTab={(back) => {
            line.step(back);
            return true;
          }}
          onPick={(item) => {
            onPick(item);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

type Line = ReturnType<typeof useLine>;
type ToolRow =
  | ({ kind: "place" } & Line["places"][number])
  | { kind: "open"; route: Line["tools"][number]["route"]; name: string };

export function ToolSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  type Item = CommandItem & { row: ToolRow };
  const placeItems: Item[] = line.places.map((place) => {
    const row: ToolRow = { kind: "place", ...place };
    return {
      value: place.tab.id,
      row,
      label: place.name,
      sub: place.context || undefined,
      meta:
        place.unwritten > 0 ? (
          <span>
            <b className="font-bold">{place.unwritten}</b> not written
          </span>
        ) : undefined,
      active: place.tab.id === line.active,
      actions: (
        <Button
          kind="quiet"
          icon={X}
          label={"Close " + place.name}
          onPress={() => void line.closePlace(place.tab)}
        />
      ),
    };
  });
  const toolItems: Item[] = line.tools.map((tool) => {
    const row: ToolRow = { kind: "open", ...tool };
    return { value: tool.route, row, label: tool.name };
  });
  return (
    <SlotPicker<Item>
      slot={slot}
      triggerLabel={"Tool: " + slot.word + "; choose a Place"}
      label="Places and tools"
      groups={[
        { key: "places", label: "This window", items: placeItems },
        { key: "tools", label: "Open a tool", items: toolItems },
      ]}
      empty="No tools available"
      footer={
        line.canDuplicate ? (
          <Button
            kind="quiet"
            label="Open another Place on this route"
            onPress={() => {
              line.close("tool");
              line.duplicate();
            }}
          >
            Open another Place
          </Button>
        ) : null
      }
      onPick={({ row }) => (row.kind === "place" ? line.select(row.tab) : line.openTool(row.route))}
    />
  );
}

export function SubjectSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const subject = line.subject;
  type Item = CommandItem & { id: unknown };
  const items: Item[] = (subject?.options ?? []).map((option) => ({
    value: canonicalRouteInput(option.id),
    id: option.id,
    label: option.label,
    active: subject?.chosen.includes(canonicalRouteInput(option.id)),
  }));
  return (
    <SlotPicker<Item>
      slot={slot}
      triggerLabel={"Subject: " + slot.word}
      label={subject ? "Choose a " + subject.noun : "Choose a subject"}
      searchable
      groups={[{ key: "subjects", label: "", items }]}
      empty={subject?.refusal ?? "No subjects available"}
      footer={
        <span className="t-small text-ink-2">
          <KeyHint>Ctrl+K</KeyHint> Find across the app
        </span>
      }
      onPick={({ id }) => subject?.choose(id)}
    />
  );
}

export function DocumentSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const desk = useDeskDoor();
  type Item = CommandItem & { docKey: string };
  const groups: CommandGroup<Item>[] = (() => {
    const byGroup = new Map<string, Item[]>();
    for (const row of line.documents) {
      const group = line.revits.length > 1 ? (row.revit ?? "") : "";
      const item: Item = {
        value: row.key,
        docKey: row.key,
        label: row.title,
        sub:
          [row.sessionLabel, row.family ? "family" : null, row.front ? "in front in Revit" : null]
            .filter(Boolean)
            .join(" · ") || undefined,
        active: row.here,
      };
      byGroup.set(group, [...(byGroup.get(group) ?? []), item]);
    }
    return [...byGroup].map(([group, items]) => ({ key: group || "docs", label: group, items }));
  })();
  return (
    <span
      className="contents"
      data-bound-document={line.bound?.key}
      data-bound-session={line.bound?.session}
    >
      <SlotPicker<Item>
        slot={slot}
        triggerLabel={
          slot.state === "must"
            ? slot.word
            : "Document: " + slot.word + "; choose this window's document"
        }
        label="Open documents, this window's first"
        groups={groups}
        empty={slot.state === "lost" ? "No other document is open" : "No matching document is open"}
        footer={
          <Button kind="quiet" label="Open a document in Revit" onPress={() => desk?.reveal()}>
            Open in Revit…
          </Button>
        }
        onPick={({ docKey }) => line.chooseDocument(docKey)}
      />
    </span>
  );
}

export function RevitSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  type Item = CommandItem & { revitId: string };
  const items: Item[] = line.revits.map((row) => ({
    value: row.id,
    revitId: row.id,
    label: row.title,
    sub: row.label,
    meta: row.count + " open",
  }));
  return (
    <SlotPicker<Item>
      slot={slot}
      triggerLabel={"Revit: " + slot.word + "; choose a session"}
      label="Running Revits"
      groups={[{ key: "revits", label: "", items }]}
      empty="No Revit is connected"
      onPick={({ revitId }) => line.documentsIn(revitId)}
    />
  );
}

export function PageSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  type Item = CommandItem & { stageId: string };
  const items: Item[] = line.stages.map((stage) => ({
    value: stage.id,
    stageId: stage.id,
    label: stage.word,
    active: stage.id === line.stage,
  }));
  return (
    <SlotPicker<Item>
      slot={slot}
      triggerLabel={"Page: " + slot.word + "; choose another page"}
      label="This tool's pages"
      groups={[{ key: "stages", label: "", items }]}
      empty="This tool has one page"
      onPick={({ stageId }) => line.chooseStage(stageId)}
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
      <RecordedSourceChip />
      <span id="pe-feedback-cancel" />
      <SettingsHelpTrigger />
    </div>
  );
}
