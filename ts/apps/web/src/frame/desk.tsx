import { useEffect, useState } from "react";
import { pane, placeCarry, split, type ThreadTab } from "@pe/agent-contracts";
import { GraphLayoutView } from "@pe/kit";
import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { paneFrame } from "@pe/web-kernel/route/body";
import { FileText, UnfoldHorizontal } from "lucide-react";
import { COMPOSER_PANE_FLOOR } from "#/chat/composer-floor";
import { inventoryOf, previousOf, useInventory } from "#/host/resource-state";
import { useShellNavigation } from "#/shell/kernel-root";
import { tabTitle } from "#/workbench/route-tabs";
import { FrameRoot, useDockParts, type FrameProps } from "./index";
import { useFrameSolve } from "./pose";
import "./desk.css";

/** The Desk (protoui H, round 3 on the kernel). Three sheets with a clear division: Places stand
 * in a narrow column at the start, the tool in the middle, Pea at the end. A folded sheet is
 * reopened from a turned corner in the head of the first sheet still open, never a rail: the
 * frame's rail draws nothing. Sheets lie on the recess ground. The document control
 * at the top of Places steps back to a whole screen of the open documents, where a Place is
 * dragged from one document's box to another to retarget it. No timeline: its home is undecided. */
const WORK = split(
  "work",
  {
    axis: "h",
    sized: "end",
    size: 380,
    minSize: COMPOSER_PANE_FLOOR,
    minOtherSize: 420,
    rails: {
      start: { title: "tool", collapseBelow: 420 },
      end: { title: "pea", collapseBelow: COMPOSER_PANE_FLOOR },
    },
  },
  pane("end"),
  pane("start"),
);
const DESK = split(
  "desk",
  { axis: "h", sized: "start", size: 152, minSize: 120, rails: { start: { title: "places" } } },
  pane("places"),
  WORK,
);
const DESK_PANES = {
  places: { label: "places", purpose: "Open Places and their document", draws: [], verbs: [] },
  end: { label: "tool", purpose: "Retained tool routes", draws: [], verbs: [] },
  start: { label: "pea", purpose: "Conversation", draws: [], verbs: [] },
};
/** Corner names, sentence case. A corner names the leaf it unfolds (`data-expands`), so focus
 * finds the reopened sheet by identity whatever the corner says. */
const SHEETS = { places: "Places", end: "Tool", start: "Pea" } as const;

export function DeskFrame(props: FrameProps) {
  const frame = useFrameSolve(DESK, "frame:desk");
  const parts = useDockParts(props, frame.dispatch, "end");
  const tabs = useShellNavigation();
  const [targeting, setTargeting] = useState(false);
  const docs = useDocuments();
  // The kernel's resolved target: the pin, else the sole open document.
  const doc = tabs?.document;
  const here = doc?.closed
    ? "Pinned document is closed"
    : (doc?.title ?? (doc?.busy ? "Reading documents…" : "Not pinned"));
  const folded = frame.solution.folded;
  // The first sheet still open wears the corners of every folded one.
  const host = folded.includes("end") ? "start" : "end";
  const corners = (leaf: string) =>
    leaf === host
      ? folded.map((id) => {
          const sheet = id as keyof typeof SHEETS;
          return (
            <Button
              key={id}
              kind="quiet"
              icon={UnfoldHorizontal}
              label={`Unfold ${SHEETS[sheet]}`}
              data-desk-corner={id}
              data-expands={id}
              onClick={() => frame.dispatch({ kind: "expand", leaf: id })}
            >
              {SHEETS[sheet]}
            </Button>
          );
        })
      : null;
  return (
    <FrameRoot>
      <div data-frame="desk" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* The desk: sheets lie on recess with a gutter all round, so no sheet is the whole page. */}
        <div
          inert={targeting}
          data-surface="recess"
          className="flex min-h-0 min-w-0 flex-1 flex-col p-(--gutter)"
        >
          {/* The solve measures inside the gutter. */}
          <div ref={frame.host} className="flex min-h-0 min-w-0 flex-1 flex-col">
            <GraphLayoutView
              layout={DESK}
              panes={DESK_PANES}
              active={() => true}
              frame={{ ...frame, rail: () => null, ground: "recess" }}
              bodies={{
                places: (body) =>
                  body(
                    <nav
                      aria-label="Places"
                      data-desk-places=""
                      className="flex flex-col gap-1 p-(--gutter)"
                    >
                      <Button
                        icon={FileText}
                        label={`Document: ${here}; step back to every open document`}
                        pressed={targeting}
                        data-desk-document=""
                        onClick={() => setTargeting(true)}
                      >
                        <span className="block min-w-0 truncate">{here}</span>
                      </Button>
                      {parts.tabs}
                      {parts.actions}
                    </nav>,
                    { ...paneFrame("fill"), ground: "sheet", leadingActions: corners("places") },
                  ),
                end: (body) =>
                  body(parts.tools, {
                    ...paneFrame("fill"),
                    ground: "sheet",
                    leadingActions: corners("end"),
                    tabs: parts.toolHead,
                  }),
                start: (body) =>
                  body(parts.pea, {
                    ...paneFrame("fill"),
                    ground: "sheet",
                    leadingActions: corners("start"),
                    tabs: parts.peaHead,
                  }),
              }}
            />
          </div>
        </div>
        {targeting && tabs && (
          <Targeting
            docs={docs}
            tabs={tabs.tabs}
            retarget={tabs.retarget}
            onClose={() => {
              setTargeting(false);
              // Back on the desk, focus returns to the control that stepped back.
              requestAnimationFrame(() =>
                document.querySelector<HTMLElement>("[data-desk-document]")?.focus(),
              );
            }}
          />
        )}
      </div>
    </FrameRoot>
  );
}

type Doc = { key: string; title: string; facts: string };

/** The open documents, read from the inventory the band's document picker reads. */
function useDocuments() {
  const inventory = useInventory();
  const list = inventoryOf(previousOf(inventory)?.sessions ?? []).flatMap((session) =>
    (session.openDocuments ?? []).map(
      (doc): Doc => ({
        key: doc.key ?? "",
        title: doc.title,
        facts: [
          doc.isActive ? "active in Revit" : null,
          doc.isFamilyDocument ? "family" : null,
          session.year ? `Revit ${session.year}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      }),
    ),
  );
  return { list: list.filter((doc) => doc.key), loading: inventory.state === "loading" };
}

/** Step back: one box per open document, each holding the Places that work on it. A Place is
 * dragged to another box, or picked up with a press and put down with the box's own press. */
function Targeting({
  docs,
  tabs,
  retarget: move,
  onClose,
}: {
  docs: ReturnType<typeof useDocuments>;
  tabs: readonly ThreadTab[];
  retarget: (tab: ThreadTab, key: string | null) => Promise<unknown>;
  onClose: () => void;
}) {
  const [held, setHeld] = useState<ThreadTab | null>(null);
  useEffect(() => {
    // Capture: route key scopes stop Esc before it reaches the window.
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  const targetOf = (tab: ThreadTab) => placeCarry(tab.route, tab.link).target ?? null;
  // The kernel's retarget act: it shows the Place and makes the band picker's own push.
  const retarget = (tab: ThreadTab, key: string | null) => {
    setHeld(null);
    void move(tab, key);
  };
  const open = new Set(docs.list.map((doc) => doc.key));
  const boxes: { key: string | null; title: string; facts: string; places: ThreadTab[] }[] = [
    ...docs.list.map((doc) => ({
      ...doc,
      places: tabs.filter((tab) => targetOf(tab) === doc.key),
    })),
    {
      key: null,
      title: "Not pinned",
      facts: "follows the only or active document",
      places: tabs.filter((tab) => targetOf(tab) === null),
    },
  ];
  const closed = tabs.filter((tab) => {
    const key = targetOf(tab);
    return key !== null && !open.has(key);
  });
  return (
    <div
      role="dialog"
      aria-label="Documents: drag a Place to the document it works on"
      data-desk-targeting=""
      data-surface="page"
      className="absolute inset-0 z-(--z-modal) flex flex-col gap-(--gutter) overflow-auto p-(--gutter)"
    >
      <p className="m-0 flex items-center gap-2">
        <span className="min-w-0 flex-1">
          This window works on one document. Drag a Place to the document it should work on.
        </span>
        <Button label="Back to the desk (Esc)" onClick={onClose}>
          Back
        </Button>
      </p>
      {docs.list.length === 0 && (
        <EmptyState story="scope" exit="open a document in Revit">
          {docs.loading ? "Reading the open documents…" : "No document is open in Revit"}
        </EmptyState>
      )}
      <div data-desk-boxes="" className="grid gap-(--gutter)">
        {boxes.map((box) => (
          <section
            key={box.key ?? "unpinned"}
            aria-label={box.title}
            data-desk-box={box.key ?? "unpinned"}
            className="flex min-w-0 flex-col gap-1 border border-line p-(--gutter)"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              const tab = tabs.find((t) => t.id === event.dataTransfer.getData("text/x-pe-place"));
              if (tab) retarget(tab, box.key);
            }}
          >
            <p className="m-0 flex min-w-0 flex-wrap items-baseline gap-2">
              <b className="min-w-0 truncate">{box.title}</b>
              <span className="t-small text-ink-mute">{box.facts}</span>
            </p>
            <span className="flex min-w-0 flex-wrap gap-1">
              {box.places.map((tab) => (
                <PlaceChip key={tab.id} tab={tab} held={held?.id === tab.id} onHold={setHeld} />
              ))}
              {box.places.length === 0 && (
                <EmptyState story="scope" exit="drag a Place here">
                  No Place works on it
                </EmptyState>
              )}
            </span>
            {held && targetOf(held) !== box.key && (
              <Button
                label={`Move ${tabTitle(held)} to ${box.title}`}
                onClick={() => retarget(held, box.key)}
              >
                Move {tabTitle(held)} here
              </Button>
            )}
          </section>
        ))}
        {closed.length > 0 && (
          <section
            aria-label="Pinned to a closed document"
            className="flex min-w-0 flex-col gap-1 border border-line p-(--gutter)"
          >
            <p className="m-0 t-small text-ink-mute">Pinned to a document that is not open</p>
            <span className="flex min-w-0 flex-wrap gap-1">
              {closed.map((tab) => (
                <PlaceChip key={tab.id} tab={tab} held={held?.id === tab.id} onHold={setHeld} />
              ))}
            </span>
          </section>
        )}
      </div>
    </div>
  );
}

function PlaceChip({
  tab,
  held,
  onHold,
}: {
  tab: ThreadTab;
  held: boolean;
  onHold: (tab: ThreadTab | null) => void;
}) {
  const name = tabTitle(tab);
  return (
    <Button
      label={`${name}: drag to another document, or press to pick up`}
      pressed={held}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData("text/x-pe-place", tab.id);
        event.dataTransfer.effectAllowed = "move";
        onHold(tab);
      }}
      onClick={() => onHold(held ? null : tab)}
    >
      {name}
    </Button>
  );
}
