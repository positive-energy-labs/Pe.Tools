/** The frame's own regions in the Foldout manual (`data-teach`, frame/r4.tsx). */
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
  pea: {
    id: "pea",
    label: "Pea",
    purpose: "Ask Pea to read, explain or change the work in this tool.",
  },
} as const;
