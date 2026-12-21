import { inkOf } from "@pe/web-kernel/scene/ink";

const attentionRoles = { selected: "select", hover: "hover", lit: "indirect" } as const;
export type AttentionMark = keyof typeof attentionRoles;

export function attentionColours(mount: Element) {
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
