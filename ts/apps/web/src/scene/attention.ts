import { inkOf } from "@pe/web-kernel/scene/ink";

/** F10: the kit owns attention colours, including their theme and mixing ratios. */
const attentionRoles = { selected: "select", hover: "hover", lit: "indirect" } as const;
export type AttentionMark = keyof typeof attentionRoles;

export function attentionColours(mount: Element) {
  // Three's colours are opaque. Composite the kit's attention washes on its page ground.
  return {
    selected: inkOf(attentionRoles.selected, mount, "page"),
    hover: inkOf(attentionRoles.hover, mount, "page"),
    lit: inkOf(attentionRoles.lit, mount, "page"),
  };
}

export const attentionMark = (
  selected: boolean,
  hovered: boolean,
  lit: boolean,
): AttentionMark | null => (selected ? "selected" : hovered ? "hover" : lit ? "lit" : null);
