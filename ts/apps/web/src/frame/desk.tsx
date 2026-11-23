import { useContext, useEffect, useState, type ReactNode } from "react";
import { pane, placeCarry, split, type ThreadTab } from "@pe/agent-contracts";
import { GraphLayoutView, type PaneRailFrame } from "@pe/kit";
import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { paneFrame } from "@pe/web-kernel/route/body";
import { inventoryOf, previousOf, useInventory } from "#/host/resource-state";
import { AppBar } from "#/navigation/app-bar";
import { useShellNavigation } from "#/shell/kernel-root";
import { tabTitle } from "#/workbench/route-tabs";
import { FrameRoot, PEA_FLOOR, useDockParts, type FrameProps } from "./index";
import { FrameCompact, FrameDocument } from "./measure";
import { useFrameSolve } from "./pose";
import "./desk.css";

/** The Desk (protoui H on the kernel). The window's ground is a desk, and the desk is the Revit
 * document: its name plate, at the start of the top bar, is the one place the document is said.
 * Places, the tool and Pea are three sheets lying on it with gutters between: Places a narrow
 * column at the start, the tool in front, Pea beside it. Each sheet's title block (the route's
 * band: name, Work, verbs) sits at its foot, as on a drawing. A folded sheet leaves a turned
 * corner in the head of the first sheet still open, never a rail. Pressing the plate steps back
 * to a screen of the open documents, where a Place is dragged from one document to another.
 * No timeline and no machine instrument: both homes are undecided (round 3). */
const WORK = split(
  "work",
  {
    axis: "h",
    sized: "end",
    size: 380,
    minSize: PEA_FLOOR,
    minOtherSize: 420,
    rails: {
      start: { title: "tool", collapseBelow: 420 },
      end: { title: "pea", collapseBelow: PEA_FLOOR },
    },
  },
  pane("end"),
  pane("start"),
);
const DESK = split(
  "desk",
  { axis: "h", sized: "start", size: 132, minSize: 112, rails: { start: { title: "places" } } },
  pane("places"),
  WORK,
);
const DESK_PANES = {
  places: { label: "places", purpose: "Open Places", draws: [], verbs: [] },
  end: { label: "tool", purpose: "Retained tool routes", draws: [], verbs: [] },
  start: { label: "pea", purpose: "Conversation", draws: [], verbs: [] },
};
/** Every fold on the desk, a route's own included, leaves a turned corner in the head of the pane
 * still open, never a rail. The corner names the leaf it unfolds (`data-expands`), so focus finds
 * the reopened pane by identity whatever the corner says. */
const sentence = (title: string) => title.charAt(0).toUpperCase() + title.slice(1);
const CORNER: PaneRailFrame = {
  place: "corner",
  render: ({ title, expands, refusal, expand }) => (
    <Button
      kind="quiet"
      label={`Unfold ${sentence(title)}`}
      data-desk-corner={expands}
      data-expands={expands}
      refusal={refusal}
      onClick={expand}
    >
      {sentence(title)}
    </Button>
  ),
};

export function DeskFrame(props: FrameProps) {
  const frame = useFrameSolve(DESK, "frame:desk");
  const parts = useDockParts(props, frame.dispatch, "end");
  const tabs = useShellNavigation();
  const [targeting, setTargeting] = useState(false);
  const docs = useDocuments();
  // A sheet: its content, then its title block at the foot. The block is the band's destination.
  // It has no head: the title block names it; a turned corner still draws the head.
  const sheet = (content: ReactNode, block: ReactNode) =>
    [
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{content}</div>
        <div data-desk-block="">{block}</div>
      </div>,
      { ...paneFrame("fill"), ground: "sheet" as const, head: false },
    ] as const;
  return (
    // The plate says the document, so the band draws no picker.
    <FrameDocument value="frame">
      <FrameRoot
        bar={
          <AppBar
            lead={<Plate docs={docs} pressed={targeting} onStepBack={() => setTargeting(true)} />}
          />
        }
      >
        <div data-frame="desk" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* The desk: sheets lie on the desk ground with a gutter all round, so no sheet is the whole page. */}
          <div
            inert={targeting}
            data-surface="desk"
            className="flex min-h-0 min-w-0 flex-1 flex-col p-(--gutter)"
          >
            {/* The solve measures inside the gutter. */}
            <div ref={frame.host} className="flex min-h-0 min-w-0 flex-1 flex-col">
              <GraphLayoutView
                layout={DESK}
                panes={DESK_PANES}
                active={() => true}
                frame={{ ...frame, rail: CORNER, ground: "desk" }}
                bodies={{
                  places: (body) =>
                    body(
                      <nav aria-label="Places" data-desk-places="">
                        {parts.tabs}
                        {parts.actions}
                      </nav>,
                      { ...paneFrame("fill"), ground: "sheet", head: false },
                    ),
                  end: (body) => body(...sheet(parts.tools, parts.toolHead)),
                  start: (body) => body(...sheet(parts.pea, parts.peaHead)),
                }}
              />
            </div>
          </div>
          {targeting && tabs && (
            <Targeting
              docs={docs}
              here={tabs.document?.key ?? null}
              tabs={tabs.tabs}
              retarget={tabs.retarget}
              onClose={() => {
                setTargeting(false);
                // Back on the desk, focus returns to the plate that stepped back.
                requestAnimationFrame(() =>
                  document.querySelector<HTMLElement>("[data-desk-plate]")?.focus(),
                );
              }}
            />
          )}
        </div>
      </FrameRoot>
    </FrameDocument>
  );
}

/** The name plate: the target document, its facts, and why it is the target. */
function Plate({
  docs,
  pressed,
  onStepBack,
}: {
  docs: ReturnType<typeof useDocuments>;
  pressed: boolean;
  onStepBack: () => void;
}) {
  const tabs = useShellNavigation();
  // The kernel's resolved target: the pin, else the sole open document.
  const doc = tabs?.document;
  const active = tabs?.tabs.find((tab) => tab.id === tabs.active?.id);
  const pinned = active ? targetOf(active) !== null : false;
  const facts = docs.list.find((d) => d.key === doc?.key)?.facts;
  const [name, state] = doc?.closed
    ? ["Pinned document is closed", "lost"]
    : doc?.title
      ? [doc.title, "doc"]
      : [doc?.busy ? "Reading documents…" : "No document", "none"];
  const by = state === "doc" ? (pinned ? "pinned" : "only document") : null;
  // Compact: the name alone. The plate sits in the AppBar's own caption row, so the bar's fit
  // counts it.
  const said = useContext(FrameCompact) ? [] : [facts, by].filter(Boolean);
  return (
    <Button
      kind="quiet"
      label={`Document: ${name}; step back to every open document`}
      pressed={pressed}
      data-desk-plate={state}
      onClick={onStepBack}
    >
      <b>{name}</b>
      {said.length > 0 && <span data-desk-plate-facts="">{said.join(" · ")}</span>}
    </Button>
  );
}

type Doc = { key: string; title: string; facts: string };
const targetOf = (tab: ThreadTab) => placeCarry(tab.route, tab.link).target ?? null;

/** The open documents, read from the inventory the band's document picker reads. */
function useDocuments() {
  const inventory = useInventory();
  const list = inventoryOf(previousOf(inventory)?.sessions ?? []).flatMap((session) =>
    (session.openDocuments ?? []).map(
      (doc): Doc => ({
        key: doc.key ?? "",
        title: doc.title,
        facts: [
          doc.isFamilyDocument ? "family" : null,
          session.year ? `Revit ${session.year}` : null,
          doc.isActive ? "active" : null,
        ]
          .filter(Boolean)
          .join(" · "),
      }),
    ),
  );
  return { list: list.filter((doc) => doc.key), loading: inventory.state === "loading" };
}

/** Step back: one desk per open document, each holding the Places that work on it as sheets. A
 * Place is dragged to another desk, or picked up with a press and put down with the desk's own. */
function Targeting({
  docs,
  here,
  tabs,
  retarget: move,
  onClose,
}: {
  docs: ReturnType<typeof useDocuments>;
  here: string | null;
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
  // The kernel's retarget act: it shows the Place and makes the band picker's own push.
  const retarget = (tab: ThreadTab, key: string | null) => {
    setHeld(null);
    void move(tab, key);
  };
  const open = new Set(docs.list.map((doc) => doc.key));
  const desks: { key: string | null; title: string; facts: string; places: ThreadTab[] }[] = [
    ...docs.list.map((doc) => ({
      ...doc,
      places: tabs.filter((tab) => targetOf(tab) === doc.key),
    })),
    {
      key: null,
      title: "Not pinned",
      facts: "follows the only document",
      places: tabs.filter((tab) => targetOf(tab) === null),
    },
  ];
  const closed = tabs.filter((tab) => {
    const key = targetOf(tab);
    return key !== null && !open.has(key);
  });
  const chips = (places: ThreadTab[]) =>
    places.map((tab) => (
      <PlaceSheet key={tab.id} tab={tab} held={held?.id === tab.id} onHold={setHeld} />
    ));
  return (
    <div
      role="dialog"
      aria-label="Open documents: drag a Place to the document it works on"
      data-desk-targeting=""
      data-surface="desk"
      className="absolute inset-0 z-(--z-modal) flex flex-col gap-(--gutter) overflow-auto p-(--gutter)"
    >
      <div className="flex items-center gap-2">
        <b className="min-w-0 flex-1">Open documents</b>
        <Button label="Back to the desk (Esc)" onClick={onClose}>
          Back
        </Button>
      </div>
      {docs.list.length === 0 && (
        <EmptyState story="scope" exit="open a document in Revit">
          {docs.loading ? "Reading the open documents…" : "No document is open in Revit"}
        </EmptyState>
      )}
      <div data-desk-boxes="">
        {desks.map((desk) => (
          <section
            key={desk.key ?? "unpinned"}
            aria-label={desk.title}
            data-desk-box={desk.key ?? "unpinned"}
            data-here={(desk.key !== null && desk.key === here) || undefined}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              const tab = tabs.find((t) => t.id === event.dataTransfer.getData("text/x-pe-place"));
              if (tab) retarget(tab, desk.key);
            }}
          >
            <p data-desk-box-plate="">
              <b>{desk.title}</b>
              <span>{desk.facts}</span>
            </p>
            <span data-desk-box-places="">
              {chips(desk.places)}
              {held && targetOf(held) !== desk.key && (
                <Button
                  kind="quiet"
                  label={`Move ${tabTitle(held)} to ${desk.title}`}
                  onClick={() => retarget(held, desk.key)}
                >
                  Put {tabTitle(held)} here
                </Button>
              )}
            </span>
          </section>
        ))}
        {closed.length > 0 && (
          <section aria-label="Pinned to a closed document" data-desk-box="closed">
            <p data-desk-box-plate="">
              <b>Closed document</b>
            </p>
            <span data-desk-box-places="">{chips(closed)}</span>
          </section>
        )}
      </div>
    </div>
  );
}

function PlaceSheet({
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
      kind="quiet"
      label={`${name}: drag to another document, or press to pick up`}
      pressed={held}
      draggable
      data-desk-place=""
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
