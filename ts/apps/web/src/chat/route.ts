import * as contracts from "./contract.ts";
import type { ContextOf } from "@pe/web-kernel/route";
import { z } from "zod";
import { threadListFields } from "../../../../packages/agent-contracts/src/routes/shared.ts";
import { textCodec } from "../../../../packages/agent-contracts/src/route-field.ts";
import { field, read, hostRead } from "@pe/agent-contracts/route";
import { route } from "@pe/web-kernel/route";
import { draw } from "@pe/web-kernel/route/draw";
import { Plus } from "lucide-react";
import { COMPOSER_PANE_FLOOR } from "./composer-floor.ts";
import { newThreadAddress } from "./session-address.ts";

const THREADS_WIDTH = 300;

export const loaded = read(
  hostRead(contracts.context, () => import("./value-fixtures.ts").then((m) => m.contextFixtures)),
);
export const fields = {
  ...threadListFields,
  turn: field(z.number().int().positive().optional(), undefined, "query"),
  prompt: { ...field(z.string().max(200), "", "query"), share: false as const, codec: textCodec },
};
export type ChatHandle = ContextOf<typeof fields, typeof loaded, never, never>;
export const module = route({
  key: "chat",
  agent: false,
  address: "/pea",
  name: "Pea",
  needs: "host",
  host: "./host.ts",
  directory: {
    group: "Ask / automate",
    summary: "The Pea agent workbench.",
    label: "Workbench",
    exposure: "Main",
    runtimeNeed: "Chat requires Tools. Some tasks also require Revit.",
    icon: "MessageSquare",
    aliases: ["chat", "agent", "assistant", "threads"],
    listed: true,
    satellites: [],
    surfaces: { web: "full", pwa: "full", tray: "compact" },
  },
  fields,
  core: loaded,
  // Both bodies own their track (the roster's Scroll, the transcript's scroller), so both fill.
  panes: {
    threads: {
      column: "start",
      width: THREADS_WIDTH,
      minWidth: 240,
      title: "Threads",
      purpose: "Choose a conversation",
      act: { label: "New thread", icon: Plus, to: newThreadAddress, reveals: "chat" },
      body: "fill",
      draw: draw("fill", () => import("./chat-drawing.tsx"), "ThreadsDrawing"),
    },
    chat: {
      // The composer's floor: the chat column wraps its prose below the reading measure, so the
      // composer is all the chat needs side by side with Threads.
      minWidth: COMPOSER_PANE_FLOOR,
      title: "Chat",
      purpose: "Read and compose",
      body: "fill",
      draw: draw("fill", () => import("./chat-drawing.tsx"), "ChatDrawing"),
    },
  },
});

/** Folded Threads beside the chat: its lip (`--control-h`) and the seam (`--gutter`). ponytail: the
 * kit's default tokens; the compact density's 20 px lip only leaves 4 px spare. */
const THREADS_LIP = 24 + 8;

/** RouteDock retains this ordinary route at /pea. Its floor is the chat at the composer's floor
 * beside folded Threads, so Chat is the pane that shows whenever only one fits, and the tracks
 * never outgrow the dock. It opens wide enough for Threads at its width beside the chat. */
export const router = {
  dock: { floor: COMPOSER_PANE_FLOOR + THREADS_LIP, size: THREADS_WIDTH + COMPOSER_PANE_FLOOR },
} as const;
