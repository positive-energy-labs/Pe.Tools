import { pane, split } from "@pe/agent-contracts";
import { routeRegistry } from "#/route/registry";

const pea = Object.values(routeRegistry).find((row) => row.dock);
if (!pea?.dock) throw Error("The shell requires a registered Pea dock");
const { floor, size, upTo } = pea.dock;

/** The window the dock opens at exactly its size; wider, it keeps that share of the window. */
const OPENING_WINDOW = 1366;

/** The shell's two sheets: tools beside the Pea dock. The dock's floor is its route's one pane at
 *  the route's floor beside every other pane folded to its lip, at the frame's measured tokens. */
export const SHEETS = split(
  "route-dock",
  {
    axis: "h",
    sized: "end",
    size,
    grow: { share: size / OPENING_WINDOW, upTo },
    minSize: floor,
    lips: Object.keys(pea.module.spec.panes).length - 1,
    minOtherSize: 420,
    rails: {
      start: { title: "tools", collapseBelow: 420 },
      end: { title: "pea" },
    },
  },
  pane("end"),
  pane("start"),
);
