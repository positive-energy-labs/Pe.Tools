/**
 * The /fans picture slot's overlay (ADR 0035 rule 2): what the closed marks cannot express of the
 * open fans' walk, handed to the kernel's picture pane as parts. The walk's drawing is the duct
 * sheet's own (`calc/picture.tsx`); this file clones the snapshot once per reading and hands flat
 * props directly to it. It mounts no picture: the kernel pane owns capture, pose, selection, marks
 * and findings.
 */
import { useMemo, type ReactNode } from "react";
import { CalcPicture } from "./calc/picture.tsx";
import type { PictureParts } from "@pe/web-kernel/scene/picture/content";
import { CalcEmpty, calcSnapshot } from "./mount.tsx";
import type { FansCalcData } from "./context.ts";
import { valueOf } from "@pe/ducts-web/context";
import type { ExecutionTarget, Many, PicturePage, ReadingState } from "@pe/host-contracts/agent";

export { espWarnings } from "./calc/picture.tsx";

export interface FanPictureProps {
  readonly calc: ReadingState<FansCalcData>;
  readonly target: ExecutionTarget | null;
  readonly fan: Many<string>;
  readonly pose: Pick<PicturePage, "layers" | "context" | "encoding">;
  readonly onPose: (patch: Partial<PicturePage>) => void;
  readonly selected: readonly string[];
  readonly onSelect: (id: string) => void;
  readonly picture: (parts: PictureParts) => ReactNode;
}

export function FanPicture(props: FanPictureProps) {
  // One drawing clone per reading. A clone per render (a camera save re-renders the route) is a
  // new snapshot to every memo below, which re-derived the whole walk and rebuilt its marks.
  const source = valueOf(props.calc)?.calcSnapshot;
  const snapshot = useMemo(() => calcSnapshot(source), [source]);
  return "kind" in snapshot ? (
    <CalcEmpty value={props.calc} />
  ) : (
    <CalcPicture {...props} snapshot={snapshot} />
  );
}
