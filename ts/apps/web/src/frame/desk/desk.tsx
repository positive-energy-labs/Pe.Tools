import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
} from "react";
import { LayoutPanelLeft, PanelLeft, X as Close, type LucideIcon } from "lucide-react";
import { Scroll } from "@pe/ui/list";
import { Button } from "@pe/ui/write";
import { move, piece } from "../move";
import { reachOf, useDeskAddress, type Reach } from "../desk";
import { chordOf } from "../line";
import { useShellLine } from "../line-scope";
import { useShellNavigation } from "#/frame/navigation";
import { useFold } from "../pose";
import { DESK, deskRoom } from "../solve";
import { useDeskPlaces, type DeskDoc, type DeskPlace } from "./model";
import { DeskPlus } from "./plus";
import { WholeDesk } from "./whole";
import "./desk.css";

/** A lucide glyph at the frame's icon size, for an icon-only button's face. */
export const glyph = (Icon: LucideIcon) => <Icon size={16} strokeWidth={1.75} aria-hidden />;

/** The desk's state and commands, one reading for the frame: its reach from the address and the
 *  person's sidebar fold, and every move between reaches. */
export function useDeskState() {
  const address = useDeskAddress();
  const sidebar = useFold("frame:desk", "sidebar", true);
  const reach = reachOf({ tool: address.tool, down: address.down, wide: !sidebar.folded });
  const [revealed, setRevealed] = useState<string | null>(null);
  const toggle = () => {
    if (address.tool) void move("desk", () => address.put(!address.down));
  };
  // Ctrl+. puts the tool down on the whole desk and picks it back up at the width it had.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || chordOf(event) !== "desk") return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  return {
    reach,
    tool: address.tool,
    revealed: reach === "whole" ? revealed : null,
    toggle,
    /** The sidebar control: from the rail it opens, from the sidebar it narrows, and from the
     *  whole desk it picks the tool back up with the sidebar open. Only it writes the fold. */
    sidebar: () =>
      void move("desk", () => {
        sidebar.set(reach === "sidebar");
        if (reach === "whole") return address.put(false);
      }),
    /** The whole desk, at one row (a Register row, a Revit session). */
    reveal: (row?: string) => {
      setRevealed(row ?? null);
      if (address.down || !address.tool) return;
      void move("desk", () => address.put(true));
    },
  };
}

export type DeskState = ReturnType<typeof useDeskState>;
export const DeskStateContext = createContext<DeskState | null>(null);
function useDesk() {
  const desk = useContext(DeskStateContext);
  if (!desk) throw Error("The desk requires its frame's state");
  return desk;
}

type Acts = Readonly<{
  active: string | null;
  open: (place: DeskPlace) => void;
  close: (place: DeskPlace) => void;
}>;
const ActsContext = createContext<Acts | null>(null);
const deskStyle: CSSProperties & { "--desk-side": string } = { "--desk-side": `${DESK.side}px` };
const useActs = () => {
  const acts = useContext(ActsContext);
  if (!acts) throw Error("Desk actions require a desk.");
  return acts;
};

/**
 * The desk is the tools pane: the up tool's sheet beside the desk's rail or sidebar, or the whole
 * desk with the tool put down on its card. A Place is one object at three sizes (a spine, a
 * compact card, a card); it is pressed to open, and its X is inside it.
 */
export function Desk({ sheet, pane, floor }: { sheet: ReactNode; pane: number; floor: number }) {
  const desk = useDesk();
  const line = useShellLine();
  const nav = useShellNavigation();
  const { docs, loose, all } = useDeskPlaces();
  const active = desk.tool ? (all.find((place) => place.id === nav?.active?.id) ?? null) : null;
  const up = desk.reach !== "whole";

  const acts: Acts = {
    active: up ? (active?.id ?? null) : null,
    open: (place) => line.select(place.tab),
    close: (place) => void move("desk", () => line.closePlace(place.tab)),
  };
  const room = desk.reach === "sidebar" ? deskRoom(pane, floor) : undefined;
  const groups = [
    ...docs.map((doc) => ({ key: doc.key, doc, places: doc.places })),
    ...(loose.length ? [{ key: "", doc: null, places: loose }] : []),
  ];
  const layer = (reach: Reach, body: ReactNode) => (
    <div
      data-desk-layer={reach}
      data-shown={desk.reach === reach || undefined}
      {...piece(`layer:${reach}`, { travel: "fade", hidden: desk.reach !== reach })}
    >
      {body}
    </div>
  );
  const plus = (
    <div data-desk-foot="">
      <DeskPlus docs={docs} onWhole={desk.reach === "whole" ? undefined : desk.toggle} />
    </div>
  );
  return (
    <ActsContext value={acts}>
      <div data-desk="" data-desk-reach={desk.reach} data-room={room} style={deskStyle}>
        <section
          data-desk-sheet=""
          data-teach="tool"
          data-surface="sheet"
          aria-label={active ? `${active.tool}, ${active.tell}` : "No tool is up"}
          {...piece("sheet", {
            travel: "reveal",
            hidden: !up,
          })}
        >
          {sheet}
        </section>
        <div data-desk-ground="" data-surface="desk" {...piece("desk", { travel: "slide" })} />
        <aside
          data-desk-floor=""
          data-teach="desk"
          aria-label="The desk"
          aria-description="Every open Place, by document; the plus adds one, Ctrl+. puts the tool down."
        >
          {layer(
            "rail",
            <>
              <div data-desk-top="">
                <DeskPair active={active} />
              </div>
              <Scroll className="flex-1 min-h-0">
                <div className="flex flex-col gap-1.5 py-1.5">
                  {groups
                    .filter((group) => group.places.length)
                    .map((group) => (
                      <section
                        key={group.key}
                        data-desk-group=""
                        data-here={group.doc?.here || undefined}
                        aria-label={group.doc ? `Open on ${group.doc.title}` : "On no document"}
                      >
                        <div data-desk-edge="">
                          <DocWord
                            id={group.key}
                            title={group.doc?.title ?? "no document"}
                            turned
                          />
                        </div>
                        <div data-desk-spines="">
                          {group.places.map((place) => (
                            <PlaceObject
                              key={place.id}
                              shape="spine"
                              place={place}
                              doc={group.doc}
                            />
                          ))}
                        </div>
                      </section>
                    ))}
                </div>
              </Scroll>
              {plus}
            </>,
          )}
          {layer(
            "sidebar",
            <>
              <div data-desk-top="">
                <DeskPair active={active} />
              </div>
              <Scroll className="flex-1">
                <Boards groups={groups} shape="compact" />
              </Scroll>
              {plus}
            </>,
          )}
          {layer(
            "whole",
            <WholeDesk
              top={<DeskPair active={active} />}
              foot={plus}
              revealed={desk.revealed}
              boards={<Boards groups={groups} shape="card" />}
            />,
          )}
        </aside>
      </div>
    </ActsContext>
  );
}

/** The desk's two width controls, one pair in one order at the desk's top left in every reach.
 *  Both are icon-only quiet buttons, so they share one height and one glyph; pressed says
 *  which reach is out. */
function DeskPair({ active }: { active: DeskPlace | null }) {
  const desk = useDesk();
  const tool = active?.tool ?? "the tool";
  const none = desk.tool ? undefined : "No tool is open to pick back up";
  return (
    <span data-desk-pair="" role="group" aria-label="Desk width" {...piece("desk-pair")}>
      <Button
        kind="quiet"
        icon={glyph(PanelLeft)}
        iconOnly
        pressed={desk.reach === "sidebar"}
        label={
          desk.reach === "sidebar"
            ? "Narrow the desk to its rail"
            : desk.reach === "whole"
              ? `Back to ${tool} with the sidebar`
              : "Open the sidebar"
        }
        refusal={none}
        onPress={desk.sidebar}
      />
      <Button
        kind="quiet"
        icon={glyph(LayoutPanelLeft)}
        iconOnly
        pressed={desk.reach === "whole"}
        aria-keyshortcuts="Control+."
        label={desk.reach === "whole" ? `Back to ${tool} (Ctrl+.)` : "Whole desk (Ctrl+.)"}
        refusal={none}
        onPress={desk.toggle}
      />
    </span>
  );
}

type Group = { key: string; doc: DeskDoc | null; places: readonly DeskPlace[] };

/** The sidebar's and the whole desk's boards: one per open document. */
function Boards({ groups, shape }: { groups: readonly Group[]; shape: "compact" | "card" }) {
  return (
    <div data-desk-boards="" data-shape={shape}>
      {groups.map(({ key, doc, places }) => (
        <section
          key={key}
          data-desk-board=""
          data-row={doc?.key}
          data-here={doc?.here || undefined}
          aria-label={doc ? `Board: ${doc.title}` : "Board: on no document"}
        >
          <header>
            <DocWord id={key} title={doc?.title ?? "on no document"} />
            {shape === "card" && (
              <span data-desk-meta="">
                {doc
                  ? `${doc.revit} · ${doc.family ? "family" : "project"}${doc.here ? " · here" : ""}`
                  : "these Places follow the window's document"}
              </span>
            )}
          </header>
          <div data-desk-cards="">
            {places.map((place) => (
              <PlaceObject key={place.id} shape={shape} place={place} doc={doc} />
            ))}
            {!places.length && (
              <span data-desk-empty="">Nothing open here. The plus below opens a tool on it.</span>
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

/** A Place, one object at three sizes. Its X is inside it; a press or Enter opens it. */
function PlaceObject({
  shape,
  place,
  doc,
}: {
  shape: "spine" | "compact" | "card";
  place: DeskPlace;
  doc: DeskDoc | null;
}) {
  const acts = useActs();
  const up = acts.active === place.id;
  const where = doc?.title ?? "no document";
  return (
    <div
      data-desk-place={place.id}
      data-shape={shape}
      data-active={up || undefined}
      {...piece(`place:${place.id}`)}
    >
      <button
        type="button"
        data-place-open=""
        aria-current={up ? "page" : undefined}
        aria-label={
          up
            ? `${place.tool} is up: ${place.tell}, on ${where}`
            : `Open ${place.tool}, ${place.tell}, on ${where}`
        }
        onClick={() => !up && acts.open(place)}
      >
        <b>{place.tool}</b>
        <span data-place-tell="">{place.tell}</span>
        {shape === "card" && (
          <dl>
            <dt>page</dt>
            <dd>{place.page ?? "first page"}</dd>
            {place.subject && (
              <>
                <dt>{place.subject.noun}</dt>
                <dd>{place.subject.value ?? "none chosen"}</dd>
              </>
            )}
          </dl>
        )}
        {shape !== "spine" && place.unwritten > 0 && (
          <strong data-place-unwritten="">{place.unwritten} not written</strong>
        )}
      </button>
      <span data-place-x="">
        <Button
          kind="quiet"
          icon={glyph(Close)}
          iconOnly
          label={`Close ${place.tool}, ${place.tell}`}
          onPress={() => acts.close(place)}
        />
      </span>
    </div>
  );
}

/** A document's name, cut in the middle to the room its slot gives it: the start and the end of
 *  a file name are what tell documents apart. `turned` stands it on the rail's edge. One piece
 *  per document, so the name travels between the rail's edge and a board's head. */
function DocWord({ id, title, turned = false }: { id: string; title: string; turned?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState(title.length);
  useLayoutEffect(() => {
    const el = ref.current?.parentElement;
    if (!el) return;
    const measure = () => {
      const room = turned ? el.clientHeight : el.clientWidth;
      const glyph = parseFloat(getComputedStyle(el).fontSize) * 0.6 || 7;
      setFit(Math.max(5, Math.floor(room / glyph)));
    };
    measure();
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    watch?.observe(el);
    return () => watch?.disconnect();
  }, [title, turned]);
  return (
    <span
      ref={ref}
      data-doc-word=""
      data-turned={turned || undefined}
      {...piece(`doc:${id}`)}
      // Pointer-only, as list's cut titles: the name is the hint, never a tab stop.
      data-hint={title}
    >
      {middle(title, fit)}
    </span>
  );
}

const middle = (text: string, room: number) => {
  if (text.length <= room) return text;
  const keep = room - 1;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`;
};
