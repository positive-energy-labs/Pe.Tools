import { declaredTeaching, type TeachingLayout } from "@pe/kit/lang/teach";
import { routeManifest } from "@pe/agent-contracts/route-manifest";
import { tutorialProducts } from "./tutorial-products.generated";

export const SHELL_REGIONS = {
  navigation: {
    id: "navigation",
    label: "Global navigation",
    purpose: "Choose a tool, work or Pea thread. Tutorial explains the current tool.",
  },
  workspace: {
    id: "workspace",
    label: "Workspace",
    purpose: "Choose a tool. For document tools, open a document in a connected Revit window.",
  },
} as const;

const SHELL_LAYOUT = {
  id: "shell",
  axis: "vertical",
  target: "start",
  size: 56,
  start: SHELL_REGIONS.navigation,
  end: SHELL_REGIONS.workspace,
} as const satisfies TeachingLayout;

export const STARTUP_TEACHING = declaredTeaching(SHELL_LAYOUT);

const manifestByPath = new Map<string, (typeof routeManifest)[number]>(
  routeManifest.map((entry) => [entry.path, entry]),
);

export const tutorialProduct = (pathname: string) => {
  const key = manifestByPath.get(pathname)?.key;
  return key && tutorialProducts.find(({ routes }) => Object.hasOwn(routes, key));
};

function layoutFromPanes(
  routeKey: string,
  panes: Readonly<Record<string, { readonly title: string; readonly purpose: string }>>,
): TeachingLayout {
  const entries = Object.entries(panes);
  const leaves: TeachingLayout[] = entries.map(([id, pane]) => ({
    id,
    label: pane.title,
    purpose: pane.purpose,
  }));
  if (leaves.length === 0) return SHELL_LAYOUT;
  return leaves.reduce((acc, leaf, index) => ({
    id: `${routeKey}-split-${index}`,
    axis: "horizontal",
    target: "start",
    size: 360,
    start: acc,
    end: leaf,
  }));
}

/** Single SPA index knows no requested route. First hydration always matches its public shell. */
export const referenceTeaching = (pathname: string) => {
  const entry = manifestByPath.get(pathname);
  return entry ? declaredTeaching(layoutFromPanes(entry.key, entry.panes)) : STARTUP_TEACHING;
};
