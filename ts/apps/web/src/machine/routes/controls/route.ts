import { handle } from "@pe/agent-contracts/handle";
import { route } from "@pe/web-kernel/route";
import { scrollBody } from "@pe/web-kernel/route/body";
import { fields, loaded } from "../../open-fields";
/**
 * Declaration only (the host registry and the address table read it). The desk's controls are plain
 * commands (`machine/open-controls.tsx`); nothing mounts this through the Route Kernel.
 */
export const module = route({
  key: "machine-controls",
  name: "Machine",
  agent: false,
  needs: "host",
  host: "./host.ts",
  directory: {
    group: "Start / open work",
    summary: "Revit lifecycle and document commands for the Register desk",
    label: "Machine",
    icon: "Server",
    exposure: "Main",
    surfaces: { web: false, pwa: false, tray: false },
    aliases: [],
    runtimeNeed: "Host document discovery and Revit lifecycle",
    listed: false,
    satellites: [],
  },
  fields,
  core: loaded,
  panes: {
    controls: {
      title: "Machine",
      purpose: "Hold the desk’s Revit controls",
      body: "scroll",
      draw: () => scrollBody(null),
      verbs: ["stop", "restart", "start", "open", "close"],
    },
  },
  verbs: {
    stop: {
      handle: handle("instances.stop"),
      label: "Stop Revit",
    },
    restart: {
      handle: handle("instances.restart"),
      label: "Hot reload Revit",
    },
    start: {
      handle: handle("instances.start"),
      label: "Start Revit and open",
    },
    open: {
      handle: handle("instances.open"),
      label: "Open document",
    },
    close: {
      handle: handle("instances.close"),
      label: "Close document",
    },
  },
});
