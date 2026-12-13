import { Floater } from "@pe/ui/overlay";
import { createContext, use, useMemo, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";

const CORNERS = ["tl", "tr", "bl", "br"] as const;
export type Corner = (typeof CORNERS)[number];

// A bottom dock stacks upward, so its first floater sits on the corner.
const DOCK: Record<Corner, string> = {
  tl: "top-0 left-0 flex-col items-start",
  tr: "top-0 right-0 flex-col items-end",
  bl: "bottom-0 left-0 flex-col-reverse items-start",
  br: "bottom-0 right-0 flex-col-reverse items-end",
};

/** The picture field's four corner docks. */
export const Docks = createContext<Partial<Record<Corner, HTMLElement | null>>>({});

type Furniture = Omit<ComponentProps<typeof Floater>, "corner" | "label"> & { corner: Corner };

/**
 * Picture furniture in a corner of the field. Floaters sharing a corner stack in its dock in mount
 * order (kit's one yield order), each keeping its own size and fold. The furniture is drawn where it
 * is computed (the model's section controls, the readout), so it reaches the dock by a portal: a
 * placement in the field, not an overlay, which overlay's no-portal rule is about. A notice (no
 * label) is never folded behind a button: it says why the picture is empty or wrong.
 */
export function Docked(p: Furniture & { label?: string }) {
  const dock = use(Docks)[p.corner];
  return dock
    ? createPortal(
        <div data-docked className="contents">
          {p.label ? (
            <Floater {...p} label={p.label} />
          ) : (
            <div className="flex max-w-[50cqi]">{p.children}</div>
          )}
        </div>,
        dock,
      )
    : null;
}

export function usePictureDocks() {
  const [docks, setDocks] = useState<Partial<Record<Corner, HTMLElement | null>>>({});
  const dockRefs = useMemo(
    () =>
      Object.fromEntries(
        CORNERS.map((c) => [
          c,
          (el: HTMLElement | null) => setDocks((d) => (d[c] === el ? d : { ...d, [c]: el })),
        ]),
      ) as Record<Corner, (el: HTMLElement | null) => void>,
    [],
  );
  return { docks, dockRefs };
}

export function DockHosts({
  dockRefs,
}: {
  dockRefs: Record<Corner, (el: HTMLElement | null) => void>;
}) {
  return (
    <>
      {CORNERS.map((c) => (
        <div
          key={c}
          ref={dockRefs[c]}
          data-dock={c}
          className={`pointer-events-none absolute flex gap-1 *:pointer-events-auto ${DOCK[c]}`}
        />
      ))}
    </>
  );
}
