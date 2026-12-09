import { route } from "@pe/web-kernel/route";
import { draw } from "@pe/web-kernel/route/draw";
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
      draw: draw("scroll", () => import("./mount"), "DesignSystemBody"),
    },
  },
});
