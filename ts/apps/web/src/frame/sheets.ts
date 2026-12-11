import { pane, split } from "@pe/host-contracts/agent";

/** The embedded conversation's pane (frame/t3-embed.tsx): the narrowest width T3's embed lays out
 *  at, the width the dock opens at, and the width it stops growing toward. T3 owns everything
 *  inside the pane; the dock only sizes it. */
const floor = 380;
const size = 440;
const upTo = 720;

/** The window the dock opens at exactly its size; wider, it keeps that share of the window. */
const OPENING_WINDOW = 1366;

/** The shell's two sheets: tools beside the Pea dock. */
export const SHEETS = split(
  "route-dock",
  {
    axis: "h",
    sized: "end",
    size,
    grow: { share: size / OPENING_WINDOW, upTo },
    minSize: floor,
    lips: 1,
    minOtherSize: 420,
    rails: {
      start: { title: "tools", collapseBelow: 420 },
      end: { title: "pea" },
    },
  },
  pane("end"),
  pane("start"),
);
