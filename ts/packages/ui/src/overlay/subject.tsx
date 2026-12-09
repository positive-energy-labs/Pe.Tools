import { cloneElement } from "react";
import type { CSSProperties, ReactElement, ReactNode, Ref } from "react";
import { OverlayContext, useAnchorName } from "./popover.tsx";

/**
 * The thing overlays inside it are about (#4). Wraps exactly one element and names it as their
 * anchor, so they open beside it, never at the pointer. A context menu passes that element as `source`.
 */
export function Subject(p: { children: ReactElement<{ style?: CSSProperties }> }) {
  const name = useAnchorName();
  const style = { ...p.children.props.style, anchorName: name };
  return (
    <OverlayContext value={{ name, subject: true }}>
      {cloneElement(p.children, { style })}
    </OverlayContext>
  );
}

/**
 * An anchor-only, pointer-transparent box for a subject with no element of its own (a projected
 * picture selection), in the positioned field's px. Overlays render inside it and stay interactive;
 * with no box nothing renders. Its element serves as a context menu's `source` through `ref`.
 */
export function SubjectFrame(p: {
  box: { x: number; y: number; w: number; h: number } | null;
  ref?: Ref<HTMLSpanElement>;
  children?: ReactNode;
}) {
  const { x: left, y: top, w: width, h: height } = p.box ?? {};
  const frame = "pointer-events-none absolute *:pointer-events-auto";
  return (
    <Subject>
      <span ref={p.ref} hidden={!p.box} className={frame} style={{ left, top, width, height }}>
        {p.children}
      </span>
    </Subject>
  );
}
