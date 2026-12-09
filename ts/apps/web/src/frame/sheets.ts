import { pane, split } from "@pe/agent-contracts";
import { CHAT_READING_WIDTH, COMPOSER_PANE_FLOOR } from "#/chat/composer-floor";

const THREADS_WIDTH = 300;
const floor = COMPOSER_PANE_FLOOR;
const size = THREADS_WIDTH + COMPOSER_PANE_FLOOR;
const upTo = THREADS_WIDTH + CHAT_READING_WIDTH;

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
