import { createContext, use, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ComponentProps } from "react";
import { Floater } from "@pe/ui/overlay";
import type { Key } from "@pe/ui/write";
import type { PicturePage } from "@pe/host-contracts/agent";
import { StageGlobe } from "#/scene/stage-globe";
import type { OrbitViewport } from "@pe/web-kernel/scene/orbit";
import type { LiveOrbit } from "#/scene/live-orbit";
import { Scene3D } from "#/scene/scene3d";
import type { SceneMeshes } from "@pe/web-kernel/scene/types";
import type { PictureBounds } from "@pe/web-kernel/scene/framing";
import { useElementIndex } from "@pe/web-kernel/element-index";
import type { PictureLine } from "@pe/web-kernel/scene/picture/content";

type Corner = ComponentProps<typeof Floater>["corner"];
export const Docks = createContext<Partial<Record<Corner, HTMLElement | null>>>({});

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

export type PictureFloater = Pick<ComponentProps<typeof Floater>, "corner" | "resize"> & {
  key: string;
  label: string;
  chord?: Key["chord"];
  says: string;
  open: boolean;
  toggle: () => void;
  body: ReactNode;
};

export function usePictureFloaters({
  picture,
  pose,
  bounds,
  lines: drawn,
  meshes,
  orbit,
  lit,
  selected,
  swap,
  flat,
}: {
  picture: PicturePage["picture"];
  pose: OrbitViewport | null;
  bounds: PictureBounds | null;
  lines: readonly PictureLine[];
  meshes: SceneMeshes | null;
  orbit: LiveOrbit;
  lit: ReadonlySet<number>;
  selected: ReadonlySet<number>;
  swap: () => void;
  flat?: { key: string; label: string; small: () => ReactNode };
}): PictureFloater[] {
  const elements = useElementIndex();
  const [globe, setGlobe] = useState(true);
  const [corner, setCorner] = useState(true);
  const segments = useMemo(() => drawn.filter((line) => line.points.length > 1), [drawn]);
  const lines = useMemo(() => {
    if (!bounds) return undefined;
    const b = bounds.subject;
    const c = [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, (b.minZ + b.maxZ) / 2];
    const k = 0.8 / Math.max(Math.hypot(b.maxX - b.minX, b.maxY - b.minY, b.maxZ - b.minZ) / 2, 1);
    return segments.map((line) => line.points.map((p) => p.map((v, j) => (v - c[j]!) * k)));
  }, [bounds, segments]);
  const linesOf = (ids: ReadonlySet<number>) =>
    lines?.filter((_, index) => ids.has(elements.idOf(segments[index]?.key ?? "")));
  const litLines = useMemo(() => linesOf(lit), [lines, segments, lit]); // eslint-disable-line react-hooks/exhaustive-deps
  const selectedLines = useMemo(() => linesOf(selected), [lines, segments, selected]); // eslint-disable-line react-hooks/exhaustive-deps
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
        <StageGlobe orbit={orbit} lines={lines} litLines={litLines} selectedLines={selectedLines} />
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
