/**
 * The /fans picture slot's overlay (ADR 0035 rule 2): what the closed marks cannot express of the
 * open fans' walk, handed to the kernel's picture pane as parts. The walk's drawing is the duct
 * sheet's own (`ducts/sheet/picture.tsx`); this file only adapts the route's props to it. It
 * mounts no picture: the kernel pane owns capture, pose, selection, marks and findings.
 */
import { systemScope } from "@pe/ducts-domain/system-scope";
import { espWord } from "@pe/host-contracts/agent/slots";
import type { DuctSnapshot } from "@pe/ducts-domain/types";
import type { SubjectKey } from "@pe/web-kernel/attention";
import { useMemo, useRef, type ReactNode } from "react";
import { CalcPicture } from "./calc/picture.tsx";
import type { PictureParts } from "@pe/web-kernel/scene/picture/content";
import { CalcEmpty, CalcFrame, calcSnapshot, useCalcData } from "./mount.tsx";
import type { FansCalcData } from "./context.ts";
import { valueOf } from "@pe/ducts-web/context";
import type { FanEspValues } from "@pe/fans-contract/fans-inputs";
import type {
  ExecutionTarget,
  Immutable,
  Many,
  PicturePage,
  ReadingState,
} from "@pe/host-contracts/agent";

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

const inWg = (value: number) => `${value.toFixed(2)} in-wg`;
/**
 * What the picture must say about a fan's ESP: rated is what the unit states, required is the
 * engine's claim. They are separate facts and never stand in for one
 * another, so a required value that is not a complete claim is named as partial, with its reach.
 */
export function espWarnings({ rated, required }: Immutable<FanEspValues>): string[] {
  if (required.kind !== "complete")
    return [
      `Required ESP is not known: ${required.kind === "to-boundary" ? `priced to ${required.boundaries.length} unruled boundar${required.boundaries.length === 1 ? "y" : "ies"}` : `${required.coverage.length} coverage gap${required.coverage.length === 1 ? "" : "s"}, ${required.blockingIds.length} blocking`}; ${inWg(required.knownInWg)} so far`,
    ];
  const need = required.requiredEspInWg;
  return [
    ...(rated.status === "invalid"
      ? [`Rated ESP is unreadable (${rated.source} ${rated.ref})`]
      : []),
    ...(rated.status === "valid" && rated.value < need
      ? [
          `Rated ESP ${inWg(rated.value)} (${rated.source} ${rated.ref}) is below the required ${inWg(need)} (${espWord(true)})`,
        ]
      : []),
  ];
}

export function FanPicture(props: FanPictureProps) {
  // One drawing clone per reading. A clone per render (a camera save re-renders the route) is a
  // new snapshot to every memo below, which re-derived the whole walk and rebuilt its marks.
  const source = valueOf(props.calc)?.calcSnapshot;
  const snapshot = useMemo(() => calcSnapshot(source), [source]);
  return "kind" in snapshot ? (
    <CalcEmpty value={props.calc} />
  ) : (
    <FanWalk {...props} snapshot={snapshot} />
  );
}

function FanWalk({
  calc,
  target,
  fan,
  pose,
  onPose,
  selected,
  onSelect,
  snapshot,
  picture,
}: FanPictureProps & { snapshot: DuctSnapshot & { sourceVersion?: string } }) {
  const { value, sheet, roster, nameOf, issue, state, fanKey } = useCalcData(
    { calc, selected },
    snapshot,
  );
  // By content: the route parses a fresh `fan` on every render for the same picked fans.
  const picked = fan.kind === "all" ? null : fan.ids.join("\n");
  const fans = useMemo(() => {
    const ids = picked === null ? null : new Set(picked.split("\n"));
    return roster.filter((row) => !ids || ids.has(fanKey(row)));
  }, [roster, picked, fanKey]);
  const jump = useRef<((key: SubjectKey) => void) | null>(null);
  const esp = sheet?.overview.espValues,
    direction = sheet?.overview.fan?.directionMismatch?.evidence;
  return (
    <CalcFrame target={target} onSelect={onSelect} snapshot={snapshot} nameOf={nameOf} jump={jump}>
      {[
        ...(direction ? [`Family direction differs from the network: ${direction}`] : []),
        ...(esp ? espWarnings(esp) : []),
      ].map((warning) => (
        <p key={warning} role="alert">
          {warning}
        </p>
      ))}
      <CalcPicture
        props={{
          page: {
            layers: pose.layers,
            context: pose.context,
            encoding: pose.encoding,
            issue,
          },
          pose: (patch) => void onPose(patch),
          select: (key) => void onSelect(key),
          work: { doc: value?.design ?? null },
          source: { version: snapshot.sourceVersion ?? "", current: calc.state === "ready" },
        }}
        snapshot={snapshot}
        sheet={sheet}
        opened={value?.opened}
        fans={fans}
        blockers={state.blockers}
        systemFans={(system) => {
          // A system's fans: the units on the runs that price it, or the roster's own word.
          const units = systemScope(snapshot, system).units;
          return roster.filter((row) => row.system === system || units.has(row.unitId)).map(fanKey);
        }}
        picture={picture}
        jump={jump}
      />
    </CalcFrame>
  );
}
