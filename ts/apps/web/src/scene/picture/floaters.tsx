/**
 * The picture pane's two floaters: the orbit globe (`G`, the camera's minimap, drawing the subject's
 * centrelines in unit-sphere space) and the other picture small, where a click swaps the two.
 */
import { createContext, use, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ComponentProps } from "react";
import { Floater } from "@pe/ui/overlay";
import type { Key } from "@pe/ui/write";
import type { PicturePage } from "@pe/host-contracts/agent";
import { StageGlobe } from "#/scene/stage-globe";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import { useLitElements, type HoverGroup } from "#/scene/lit-elements";
import type { LiveOrbit } from "#/scene/live-orbit";
import { Scene3D } from "#/scene/scene3d";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import type { PictureBounds } from "@pe/web-kernel/scene/framing";
import { useElementIndex } from "@pe/web-kernel/element-index";
import type { PictureLine } from "@pe/web-kernel/scene/picture/content";

type Corner = ComponentProps<typeof Floater>["corner"];
/** The picture field's four corner docks. */
export const Docks = createContext<Partial<Record<Corner, HTMLElement | null>>>({});

/**
 * Picture furniture in a corner of the field. Floaters sharing a corner stack in its dock in mount
 * order (kit's one yield order), each keeping its own size and fold. The furniture is drawn where it
 * is computed (the model's section controls, the readout), so it reaches the dock by a portal: a
 * placement in the field, not an overlay, which overlay's no-portal rule is about. A notice (no
 * label) is never folded behind a button: it says why the picture is empty or wrong.
 */
type Furniture = Omit<ComponentProps<typeof Floater>, "corner" | "label"> & { corner: Corner };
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

/** One corner floater the picture draws, toggles from its head, and binds a chord to. */
export type PictureFloater = Pick<ComponentProps<typeof Floater>, "corner" | "resize"> & {
  key: string;
  label: string;
  chord?: Key["chord"];
  says: string;
  open: boolean;
  toggle: () => void;
  body: ReactNode;
};

type GlobeLine = readonly (readonly number[])[];

/**
 * The globe with what the schematic marks: the hover-lit set heavy, the selection underlaid. Its
 * own component because hover moves with the pointer: it re-renders the globe, not the picture.
 */
function LitGlobe(p: {
  orbit: LiveOrbit;
  lines: readonly GlobeLine[] | undefined;
  segments: readonly PictureLine[];
  hoverGroup?: HoverGroup;
}) {
  const elements = useElementIndex();
  const { lit, selected } = useLitElements(p.hoverGroup);
  const linesOf = (ids: ReadonlySet<number>) =>
    p.lines?.filter((_, index) => ids.has(elements.idOf(p.segments[index]?.key ?? "")));
  const litLines = useMemo(() => linesOf(lit), [p.lines, p.segments, lit]); // eslint-disable-line react-hooks/exhaustive-deps
  const selectedLines = useMemo(() => linesOf(selected), [p.lines, p.segments, selected]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <StageGlobe orbit={p.orbit} lines={p.lines} litLines={litLines} selectedLines={selectedLines} />
  );
}

export function usePictureFloaters({
  picture,
  pose,
  bounds,
  lines: drawn,
  meshes,
  orbit,
  hoverGroup,
  swap,
  flat,
}: {
  picture: PicturePage["picture"];
  pose: OrbitViewport | null;
  bounds: PictureBounds | null;
  lines: readonly PictureLine[];
  meshes: SceneMeshes | null;
  orbit: LiveOrbit;
  /** Hovering an element also lights these on the globe (its section). */
  hoverGroup?: HoverGroup;
  swap: () => void;
  /** The flat picture, drawn small; absent = the picture has one mode and no corner. */
  flat?: { key: string; label: string; small: () => ReactNode };
}): PictureFloater[] {
  const [globe, setGlobe] = useState(true);
  const [corner, setCorner] = useState(true);
  const segments = useMemo(() => drawn.filter((line) => line.points.length > 1), [drawn]);
  // The globe draws the subject's centrelines in unit-sphere space, scaled from its own radius.
  const lines = useMemo(() => {
    if (!bounds) return undefined;
    const b = bounds.subject;
    const c = [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, (b.minZ + b.maxZ) / 2];
    const k = 0.8 / Math.max(Math.hypot(b.maxX - b.minX, b.maxY - b.minY, b.maxZ - b.minZ) / 2, 1);
    return segments.map((line) => line.points.map((p) => p.map((v, j) => (v - c[j]!) * k)));
  }, [bounds, segments]);
  return [
    {
      key: "globe",
      label: "globe",
      chord: "G",
      says: "Show or hide the globe: drag it to turn the camera, click a stop to look from there; it holds the projection and wiggle",
      corner: "tr",
      resize: { key: "pe.picture.globe", min: [220, 220], max: [420, 420] },
      open: globe && picture === "model",
      toggle: () => setGlobe(!globe),
      body: pose ? (
        <LitGlobe orbit={orbit} lines={lines} segments={segments} hoverGroup={hoverGroup} />
      ) : (
        <p className="p-2 text-ink-2">no pose yet</p>
      ),
    },
    ...(flat
      ? ([
          {
            key: "corner",
            label: picture === "model" ? `${flat.label}, small` : "model, small",
            says: "The other picture, small; a click swaps it with the main one",
            corner: "br",
            resize: { key: "pe.picture.corner", min: [300, 176], max: [640, 400] },
            open: corner,
            toggle: () => setCorner(!corner),
            body: (
              // The whole small picture is the press target, which a framed write button does not fill.
              <button
                type="button"
                aria-label={`swap: the ${picture === "model" ? flat.label : "model"} large`}
                data-picture-corner={picture === "model" ? flat.key : "model"}
                className="block size-full"
                onClick={swap}
              >
                <span className="pointer-events-none flex size-full min-h-0 flex-col overflow-hidden">
                  {picture === "model" ? (
                    flat.small()
                  ) : meshes && pose ? (
                    <Scene3D readout={null} className="size-full" meshes={meshes} orbit={orbit} />
                  ) : (
                    <span className="m-auto text-ink-2">model</span>
                  )}
                </span>
              </button>
            ),
          },
        ] satisfies PictureFloater[])
      : []),
  ] satisfies PictureFloater[];
}
