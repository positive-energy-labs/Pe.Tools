import { historyOf, captureVisit } from "#/route/url";
import { createContext, useContext } from "react";
import { routeFacingSchema, type RouteFacing } from "@pe/host-contracts/agent";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { rawQuery } from "#/route/url";
import { useShellNavigation } from "#/frame/navigation";

export type Face = "tool" | RouteFacing;
const FACING = "facing";

const faceOf = (search: URLSearchParams): Face =>
  routeFacingSchema.safeParse(search.get(FACING)).data ?? "tool";

function faced(search: URLSearchParams, face: RouteFacing) {
  const next = new URLSearchParams(search);
  if (faceOf(search) === face) next.delete(FACING);
  else next.set(FACING, face);
  return next;
}

export const HELP_CHORD = { hotkey: "Alt+/", label: "How this tool works" } as const;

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

export type Reach = "rail" | "whole";
const DESK = "desk";

const isDown = (search: URLSearchParams) => search.get(DESK) === "whole";

function putDown(search: URLSearchParams, down: boolean) {
  const next = new URLSearchParams(search);
  if (down) next.set(DESK, "whole");
  else next.delete(DESK);
  return next;
}

export const reachOf = ({ tool, down }: { tool: boolean; down: boolean }): Reach =>
  !tool || down ? "whole" : "rail";

export type DeskDoor = Readonly<{ toggle(): void; reveal(row?: string): void }>;
export const DeskDoors = createContext<DeskDoor | null>(null);
export const useDeskDoor = () => useContext(DeskDoors);

export function useDeskAddress() {
  const router = useRouter();
  const nav = useShellNavigation();
  const down = useRouterState({
    select: (state) => isDown(new URLSearchParams(state.location.searchStr)),
  });
  return {
    tool: !!nav?.route && nav.route !== "home" && nav.route !== "chat",
    down,
    put: (next: boolean) =>
      nav?.write(captureVisit(historyOf(router)), putDown(rawQuery(router), next)),
  };
}
