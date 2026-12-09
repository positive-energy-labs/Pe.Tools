import type { Move } from "@pe/kit/lang/pane";
import type { SlotName } from "./sentence";

export type LineState = Readonly<{
  find: Readonly<{ text: string }> | null;
  picker: SlotName | null;
  refusal: Readonly<{ slot: SlotName; says: string }> | null;
}>;
export const LINE_START: LineState = { find: null, picker: null, refusal: null };

export type LineEvent =
  | { kind: "slot"; slot: SlotName; refusal: string | null }
  | { kind: "walk"; slot: SlotName }
  | { kind: "close"; slot: SlotName }
  | { kind: "address" }
  | { kind: "escape" | "find-close" }
  | { kind: "find-open"; text?: string };

export function line(state: LineState, event: LineEvent): LineState {
  switch (event.kind) {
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

/** The move an event makes, whatever sent it (a press, a key, a mark): the find's own move when
 *  the find opens or closes. The desk's moves are the desk's (`frame/desk`). */
export function lineMove(state: LineState, event: LineEvent): { move: Move } | null {
  const next = line(state, event);
  return (state.find !== null) !== (next.find !== null) ? { move: "find" } : null;
}
