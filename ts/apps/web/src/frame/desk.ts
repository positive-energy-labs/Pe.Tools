import { historyOf, captureVisit } from "#/route/url";
import { createContext, useContext } from "react";
import { routeFacingSchema, type RouteFacing } from "@pe/agent-contracts";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { rawQuery } from "#/route/url";
import { useShellNavigation } from "#/frame/navigation";

/** What the front surface shows. `tool` is the window key's absence (`?facing=`, one of
 *  agent-contracts `windowKeys`): a face is the window's, never a Place's, so a Place switch or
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

/** How much of the tools pane the desk takes: its rail beside the up tool, its sidebar beside
 *  it, or the whole pane with the tool put down. Derived, never stored. */
export type Reach = "rail" | "sidebar" | "whole";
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

/** No tool up, or the tool put down, is the whole desk; else the person's sidebar choice. */
export const reachOf = ({ tool, down, wide }: { tool: boolean; down: boolean; wide: boolean }) =>
  (!tool || down ? "whole" : wide ? "sidebar" : "rail") satisfies Reach;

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
    tool: !!nav?.route,
    down,
    /** Put down (true) or pick up (false); it replaces the history entry, adding no Back step. */
    put: (next: boolean) =>
      nav?.write(captureVisit(historyOf(router)), putDown(rawQuery(router), next)),
  };
}
