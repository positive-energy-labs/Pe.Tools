import { historyOf, captureVisit } from "#/route/url";
import { createContext, useContext } from "react";
import { routeFacingSchema, type RouteFacing } from "@pe/host-contracts/agent";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { rawQuery } from "#/route/url";
import { useShellNavigation } from "#/frame/navigation";

/** What the front surface shows. `tool` is the window key's absence (`?facing=`, one of
 *  host-contracts/agent `windowKeys`): a face is the window's, never a Place's, so a Place switch or
 *  a pasted link lands on the tool. */
export type Face = "tool" | RouteFacing;
const FACING = "facing";

const faceOf = (search: URLSearchParams): Face =>
  routeFacingSchema.safeParse(search.get(FACING)).data ?? "tool";

/** The address with `face` shown; pressing the shown face returns to the tool. */
function faced(search: URLSearchParams, face: RouteFacing) {
  const next = new URLSearchParams(search);
  if (faceOf(search) === face) next.delete(FACING);
  else next.set(FACING, face);
  return next;
}

/** The manual's chord: `?facing=tutorial` shows the Foldout manual beside the tool (frame/r4.tsx). */
export const HELP_CHORD = { hotkey: "Alt+/", label: "How this tool works" } as const;

/** The face in front and its one door: a press replaces the history entry, so Back switches Places. */
export function useFace() {
  const router = useRouter();
  const nav = useShellNavigation();
  const face = useRouterState({
    select: (state) => faceOf(new URLSearchParams(state.location.searchStr)),
  });
  return {
    face,
    toggle: (to: RouteFacing) =>
      nav?.write(captureVisit(historyOf(router)), faced(rawQuery(router), to)),
  };
}

/** How much of the tools pane the desk takes: its rail beside the up tool, or the whole pane with
 *  the tool put down. Derived, never stored. */
export type Reach = "rail" | "whole";
/** `?desk=whole`, a window key: the up Place is put down on the whole desk, and the address
 *  still names it, so a reload keeps the tool to pick up. */
const DESK = "desk";

const isDown = (search: URLSearchParams) => search.get(DESK) === "whole";

/** The address with the up tool put down, or picked back up. */
function putDown(search: URLSearchParams, down: boolean) {
  const next = new URLSearchParams(search);
  if (down) next.set(DESK, "whole");
  else next.delete(DESK);
  return next;
}

/** No tool up, or the tool put down, is the whole desk; else its spine rail beside the tool. */
export const reachOf = ({ tool, down }: { tool: boolean; down: boolean }): Reach =>
  !tool || down ? "whole" : "rail";

/** The desk's commands, for surfaces outside it (a Register row, a Revit session, Find): put the
 *  tool down or pick it up (Ctrl+.), and show the whole desk at one row. Null outside the frame. */
export type DeskDoor = Readonly<{ toggle(): void; reveal(row?: string): void }>;
export const DeskDoors = createContext<DeskDoor | null>(null);
export const useDeskDoor = () => useContext(DeskDoors);

/** Reads the address once for the desk. */
export function useDeskAddress() {
  const router = useRouter();
  const nav = useShellNavigation();
  const down = useRouterState({
    select: (state) => isDown(new URLSearchParams(state.location.searchStr)),
  });
  return {
    // Home and Pea draw in the dock. Neither address has a tool sheet to put over the desk.
    tool: !!nav?.route && nav.route !== "home" && nav.route !== "chat",
    down,
    /** Put down (true) or pick up (false); it replaces the history entry, adding no Back step. */
    put: (next: boolean) =>
      nav?.write(captureVisit(historyOf(router)), putDown(rawQuery(router), next)),
  };
}
