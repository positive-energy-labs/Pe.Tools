import { useRouter, useRouterState } from "@tanstack/react-router";
import { rawQuery } from "#/route/url";
import { useShellNavigation } from "./places-navigation";

/** What the front surface shows. `tool` is the window key's absence (`?facing=`, one of
 *  agent-contracts `windowKeys`): a face is the window's, never a Place's, so a Place switch or
 *  a pasted link lands on the tool. */
export type Face = "tool" | "tutorial" | "settings";
const FACING = "facing";

export const faceOf = (search: URLSearchParams): Face => {
  const value = search.get(FACING);
  return value === "tutorial" || value === "settings" ? value : "tool";
};

/** The address with `face` shown; pressing the shown face returns to the tool. */
export function faced(search: URLSearchParams, face: Exclude<Face, "tool">) {
  const next = new URLSearchParams(search);
  if (faceOf(search) === face) next.delete(FACING);
  else next.set(FACING, face);
  return next;
}

/** The face in front and its one door: each press is a named move in history, so Back undoes it. */
export function useFace() {
  const router = useRouter();
  const nav = useShellNavigation();
  const face = useRouterState({
    select: (state) => faceOf(new URLSearchParams(state.location.searchStr)),
  });
  return {
    face,
    toggle: (to: Exclude<Face, "tool">) => nav?.write(faced(rawQuery(router), to), "push"),
  };
}
