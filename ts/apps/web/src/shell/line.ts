import type { SlotName } from "./sentence";

export type LineState = Readonly<{
  picker: SlotName | null;
  refusal: Readonly<{ slot: SlotName; says: string }> | null;
}>;
export const LINE_START: LineState = { picker: null, refusal: null };

export type LineEvent =
  | { kind: "slot"; slot: SlotName; refusal: string | null }
  | { kind: "walk"; slot: SlotName }
  | { kind: "close"; slot: SlotName }
  | { kind: "address" };

export function line(state: LineState, event: LineEvent): LineState {
  switch (event.kind) {
    case "slot":
      return event.refusal
        ? { picker: null, refusal: { slot: event.slot, says: event.refusal } }
        : { picker: state.picker === event.slot ? null : event.slot, refusal: null };
    case "walk":
      return { picker: event.slot, refusal: null };
    case "close":
      return state.picker === event.slot ? LINE_START : state;
    case "address":
      return LINE_START;
  }
}
