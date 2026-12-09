import { route } from "@pe/web-kernel/route";
import { scrollBody } from "@pe/web-kernel/route/body";

/**
 * Declaration only (the host registry, the address table and Pea's directory read it). The surface
 * is the plain file route `routes/versions.tsx`; nothing mounts this through the Route Kernel.
 */

export const module = route({
  key: "versions",
  name: "Versions",
  needs: "browser",
  agent: false,
  directory: {
    label: "Versions",
    exposure: "Main",
    group: "Inspect changes",
    icon: "GitBranch",
    runtimeNeed: "Browser",
    summary: "Compare changes on a siding with the main model.",
    aliases: ["sidings", "compare"],
    listed: true,
    satellites: [],
    surfaces: { web: "full", pwa: "full", tray: false },
  },
  fields: {},
  panes: {
    versions: {
      title: "Versions",
      purpose: "See how model versions and sidings fit together",
      body: "scroll",
      draw: () => scrollBody(null),
    },
  },
});
