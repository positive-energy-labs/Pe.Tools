import { pane, split } from "@pe/host-contracts/agent";

const floor = 380;
const size = 440;
const upTo = 720;

const OPENING_WINDOW = 1366;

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
