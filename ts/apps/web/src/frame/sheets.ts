import { pane, split } from "@pe/agent-contracts";
import { routeRegistry } from "#/route/registry";

const peaDock = Object.values(routeRegistry).find((row) => row.dock)?.dock;
if (!peaDock) throw Error("The shell requires a registered Pea dock");

/** The shell's two sheets: tools beside the Pea dock, which opens at the dock's size and holds
 *  its floor. */
export const SHEETS = split(
  "route-dock",
  {
    axis: "h",
    sized: "end",
    size: peaDock.size,
    minSize: peaDock.floor,
    minOtherSize: 420,
    rails: {
      start: { title: "tools", collapseBelow: 420 },
      end: { title: "pea", collapseBelow: peaDock.floor },
    },
  },
  pane("end"),
  pane("start"),
);
