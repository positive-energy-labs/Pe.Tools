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
import { useRouterState } from "@tanstack/react-router";
import { canonicalRouteInput } from "@pe/agent-contracts";
import { Button } from "@pe/kit/lang/button";
import { KeyHint } from "@pe/kit/lang/key-hint";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { piece } from "@pe/kit/lang/move";
import { RecordedSourceChip } from "#/machine/devices";
import { PanelSettingsButton } from "./panel";
import { useOpenRegisterRow } from "./register-rows";
import { RouteControlsOutlet, useRouteControlPresence } from "#/navigation/route-controls";
import { locationLabel } from "#/navigation/model";
import { RouteHelpButton } from "#/route/help";
import { useSurfaceHost } from "#/navigation/surface-host";
import { useShellLine } from "#/shell/line-scope";
import type { Mark, Slot } from "#/shell/sentence";
import { FrameCompact, useCaptionOverflow } from "./measure";
import { useWindowChrome, WindowHistory } from "#/navigation/window-chrome";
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
      <WindowHistory />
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

function usePicker(slot: Slot) {
  const line = useLine();
  const edge = useContext(Edge);
  return {
    anchor: "trigger" as const,
    face: "word" as const,
    hang: edge,
    derived: slot.state === "derived",
    unset: slot.state === "unset" || slot.state === "none",
    must: slot.state === "must",
    caution: slot.state === "lost",
    refusal: line.state.refusal?.slot === slot.name ? line.state.refusal.says : null,
    trigger: slot.word,
    open: line.state.picker === slot.name,
    onOpenChange: (open: boolean) => (open ? line.press(slot.name) : line.close(slot.name)),
    onTab: line.step,
  };
}

type Line = ReturnType<typeof useLine>;
type ToolRow =
  | ({ kind: "place" } & Line["places"][number])
  | { kind: "open"; route: Line["tools"][number]["route"]; name: string };

export function ToolSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const picker = usePicker(slot);
  const rows: ToolRow[] = [
    ...line.places.map((place) => ({ kind: "place" as const, ...place })),
    ...line.tools.map((tool) => ({ kind: "open" as const, ...tool })),
  ];
  return (
    <ListPopup<ToolRow>
      {...picker}
      triggerLabel={"Tool: " + slot.word + "; choose a Place"}
      aria-label="Places and tools"
      items={rows}
      keyOf={(row) => (row.kind === "place" ? row.tab.id : row.route)}
      labelOf={(row) => row.name}
      groupOf={(row) => (row.kind === "place" ? "This window" : "Open a tool")}
      empty="No tools available"
      row={(row) => ({
        label: row.name,
        sub: row.kind === "place" ? row.context || undefined : undefined,
        meta:
          row.kind === "place" && row.unwritten > 0 ? (
            <span>
              <b className="font-bold">{row.unwritten}</b> not written
            </span>
          ) : undefined,
        active: row.kind === "place" && row.tab.id === line.active,
        actions:
          row.kind === "place" ? (
            <Button
              kind="quiet"
              icon={X}
              label={"Close " + row.name}
              onPress={() => line.closePlace(row.tab)}
            />
          ) : undefined,
      })}
      footer={
        line.active ? (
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
      onPick={(row) => (row.kind === "place" ? line.select(row.tab) : line.openTool(row.route))}
    />
  );
}

export function SubjectSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const picker = usePicker(slot);
  const subject = line.subject;
  return (
    <ListPopup
      {...picker}
      triggerLabel={"Subject: " + slot.word}
      aria-label={subject ? "Choose a " + subject.noun : "Choose a subject"}
      items={subject?.options ?? []}
      searchAbove={0}
      keyOf={(option) => canonicalRouteInput(option.id)}
      labelOf={(option) => option.label}
      searchTrail={<KeyHint>Ctrl+K</KeyHint>}
      empty={subject?.refusal ?? "No subjects available"}
      row={(option) => ({
        label: option.label,
        active: subject?.chosen.includes(canonicalRouteInput(option.id)),
      })}
      onPick={(option) => subject?.choose(option.id)}
    />
  );
}

export function DocumentSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const picker = usePicker(slot);
  return (
    <span
      className="contents"
      data-bound-document={line.bound?.key}
      data-bound-session={line.bound?.session}
    >
      <ListPopup
        {...picker}
        triggerLabel={
          slot.state === "must"
            ? slot.word
            : "Document: " + slot.word + "; choose this window's document"
        }
        aria-label="Open documents, this window's first"
        items={line.documents}
        keyOf={(row) => row.key}
        labelOf={(row) => row.title}
        groupOf={line.revits.length > 1 ? (row) => row.revit : undefined}
        empty={slot.state === "lost" ? "No other document is open" : "No matching document is open"}
        row={(row) => ({
          label: row.title,
          sub:
            [row.sessionLabel, row.family ? "family" : null, row.front ? "in front in Revit" : null]
              .filter(Boolean)
              .join(" · ") || undefined,
          active: row.here,
        })}
        onPick={(row) => line.chooseDocument(row.key)}
        footer={
          <Button kind="quiet" label="Open a document in Revit" onPress={() => line.desk()}>
            Open in Revit…
          </Button>
        }
      />
    </span>
  );
}

export function RevitSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const picker = usePicker(slot);
  return (
    <ListPopup
      {...picker}
      triggerLabel={"Revit: " + slot.word + "; choose a session"}
      aria-label="Running Revits"
      items={line.revits}
      keyOf={(row) => row.id}
      labelOf={(row) => row.title}
      empty="No Revit is connected"
      row={(row) => ({ label: row.title, sub: row.label, meta: row.count + " open" })}
      onPick={(row) => line.documentsIn(row.id)}
    />
  );
}

export function PageSlot({ slot }: { slot: Slot }) {
  const line = useLine();
  const picker = usePicker(slot);
  return (
    <ListPopup
      {...picker}
      triggerLabel={"Page: " + slot.word + "; choose another page"}
      aria-label="This tool's pages"
      items={line.stages}
      keyOf={(stage) => stage.id}
      labelOf={(stage) => stage.word}
      empty="This tool has one page"
      row={(stage) => ({ label: stage.word, active: stage.id === line.stage })}
      onPick={(stage) => line.chooseStage(stage.id)}
    />
  );
}

export function LineMark({ mark }: { mark: Mark }) {
  const line = useLine();
  const open = useOpenRegisterRow(
    line.state.panel || line.state.find ? line.closePanel : undefined,
  );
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
  const compact = useContext(FrameCompact);
  const hasRouteControls = useRouteControlPresence("controls");
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return (
    <div data-line-doors="">
      <RouteControlsOutlet />
      {!hasRouteControls && (
        <RouteHelpButton
          name={locationLabel(pathname)}
          docs="Choose the document, tool, page or subject from its word in the sentence."
        />
      )}
      <RecordedSourceChip />
      <span id="pe-feedback-cancel" />
      <PanelSettingsButton compact={compact} />
    </div>
  );
}
