import type { Move, MoveWay } from "@pe/kit/lang/move";
import type { SlotName } from "./sentence";

export const PANEL_PAGES = ["documents", "tutorial", "settings"] as const;
export type PanelPage = (typeof PANEL_PAGES)[number];

export type LineState = Readonly<{
  panel: Readonly<{ page: PanelPage; focus: string | null }> | null;
  find: Readonly<{ text: string }> | null;
  picker: SlotName | null;
  refusal: Readonly<{ slot: SlotName; says: string }> | null;
}>;
export const LINE_START: LineState = { panel: null, find: null, picker: null, refusal: null };

export type LineEvent =
  | { kind: "slot"; slot: SlotName; refusal: string | null }
  | { kind: "walk"; slot: SlotName }
  | { kind: "close"; slot: SlotName }
  | { kind: "address" }
  | { kind: "panel"; page: PanelPage; focus?: string | null }
  | { kind: "desk" | "escape" | "find-close" }
  | { kind: "find-open"; text?: string };

export function line(state: LineState, event: LineEvent): LineState {
  switch (event.kind) {
    case "panel":
      return { ...LINE_START, panel: { page: event.page, focus: event.focus ?? null } };
    case "desk":
      return state.panel?.page === "documents"
        ? LINE_START
        : line(state, { kind: "panel", page: "documents" });
    case "find-open":
      return { ...state, picker: null, refusal: null, find: { text: event.text ?? "" } };
    case "find-close":
      return { ...state, find: null };
    case "escape":
      return state.find ? { ...state, find: null } : LINE_START;
    case "slot":
      return event.refusal
        ? { ...LINE_START, picker: null, refusal: { slot: event.slot, says: event.refusal } }
        : { ...LINE_START, picker: state.picker === event.slot ? null : event.slot, refusal: null };
    case "walk":
      return { ...LINE_START, picker: event.slot };
    case "close":
      return state.picker === event.slot ? LINE_START : state;
    case "address":
      return LINE_START;
  }
}

export type LineChord = "subject" | "find" | "desk" | "link";
export function chordOf(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">,
): LineChord | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === "k") return event.shiftKey ? "find" : "subject";
  if (event.shiftKey) return null;
  return key === "." ? "desk" : key === "l" ? "link" : null;
}

export function panelMove(
  from: PanelPage | null,
  to: PanelPage | null,
): { move: Move; way: MoveWay } | null {
  if (from === to) return null;
  if (from === null || to === null) {
    const page = from ?? to;
    return { move: page === "documents" ? "desk" : "drawer", way: to === null ? "back" : "fore" };
  }
  if (from === "documents" || to === "documents")
    return { move: "drawer", way: to === "documents" ? "back" : "fore" };
  return {
    move: "leaf",
    way: PANEL_PAGES.indexOf(to) > PANEL_PAGES.indexOf(from) ? "fore" : "back",
  };
}

/** The page a person sees: the Desk is the first screen at Home. */
export const shownPage = (state: LineState, onTool: boolean): PanelPage | null =>
  state.panel?.page ?? (onTool ? null : "documents");

/** The move an event makes, whatever sent it (a press, a key, a mark, the find): the panel's
 * axis when the shown page changes, else the find's own move when only the find goes. One rule,
 * so no door changes the panel with no motion. */
export function lineMove(
  state: LineState,
  event: LineEvent,
  onTool: boolean,
): { move: Move; way?: MoveWay } | null {
  const next = line(state, event);
  const step = panelMove(shownPage(state, onTool), shownPage(next, onTool));
  if (step) return step;
  return (state.find !== null) !== (next.find !== null) ? { move: "find" } : null;
}
