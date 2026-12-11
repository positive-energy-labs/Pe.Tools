/** The stage verbs: a chord each, and the sentence the picture pane's help teaches. */
export const STAGE_ACTIONS = {
  frame: {
    label: "frame",
    description: "Frame the selection; with nothing selected, fit the picture",
    chord: "F",
  },
  projection: {
    label: "perspective or parallel",
    description: "Switch projection, keeping the look-at and framing",
    chord: "O",
  },
  look: {
    label: "plan or isometric",
    description: "Look down or isometric, keeping pivot and zoom",
    chord: "P",
  },
  north: {
    label: "look north",
    description: "Look north, keeping elevation, pivot and zoom",
    chord: "N",
  },
  wiggle: {
    label: "wiggle",
    description:
      "Circle the camera briefly about the target for depth, then return to the same view; any input stops it",
    chord: "W",
  },
} as const satisfies Record<string, { label: string; description: string; chord: string }>;

/** The picture's two modes, the model and a surface's flat picture, as the pane strip and Help
 * teach them; `S` swaps them. */
export const pictureModes = (flat: { key: string; label: string; says?: string }) => [
  { key: "model", label: "model", says: "The model large, the other in the corner" },
  {
    key: flat.key,
    label: flat.label,
    says: flat.says ?? `The ${flat.label} large, the other in the corner`,
  },
];
