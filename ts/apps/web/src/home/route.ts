import { route } from "@pe/web-kernel/route";
import { scrollBody } from "@pe/web-kernel/route/body";

/**
 * Declaration only (the host registry, the address table and Pea's directory read it). Home is the
 * plain file route `routes/index.tsx`; nothing mounts this through the Route Kernel.
 */
export const module = route({
  key: "home",
  name: "Home",
  address: "/",
  needs: "browser",
  directory: {
    label: "Home",
    exposure: "Main",
    group: "Start / open work",
    icon: "House",
    runtimeNeed: "Host activity and tool directory",
    summary: "Find tools and resume open work",
    aliases: [],
    listed: false,
    satellites: [],
    surfaces: { web: "full", pwa: "full", tray: "compact" },
  },
  fields: {},
  panes: {
    main: {
      title: "Home",
      purpose: "Find tools and inspect activity",
      body: "scroll",
      draw: () => scrollBody(null),
    },
  },
});
