import { route } from "@pe/web-kernel/route";
import { scrollBody } from "@pe/web-kernel/route/body";

/**
 * Declaration only (the host registry, the address table and Pea's directory read it). The surface
 * is the plain file route `routes/design-system.tsx`; nothing mounts this through the Route Kernel.
 */
export const module = route({
  key: "design-system",
  name: "Design System",
  needs: "browser",
  directory: {
    label: "Design language",
    exposure: "Preview",
    group: "Explore / maintain",
    icon: "Palette",
    runtimeNeed: "Browser swatch",
    summary: "Live tokens, kit primitives, the editor and the Revit facsimile",
    aliases: ["Design", "language"],
    listed: true,
    satellites: [{ to: "/design-system/revit", label: "revit" }],
    surfaces: { web: "full", pwa: "full", tray: false },
  },
  fields: {},
  panes: {
    main: {
      title: "Design System",
      purpose: "Browse live tokens and kit primitives",
      body: "scroll",
      draw: () => scrollBody(null),
    },
  },
});
