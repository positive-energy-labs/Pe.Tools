import { useRef, type PointerEvent, type ReactNode } from "react";
import { Menu, useCollection } from "@pe/ui/list";
import { Button, Input, Switcher } from "@pe/ui/write";
import type { SceneView, SceneSection } from "@pe/host-contracts/agent";
import type { Bounds } from "@pe/web-kernel/scene/types";
import type { Project } from "@pe/web-kernel/scene/projection";
import { PRESETS } from "./presets";
import {
  fitSection,
  limitsOf,
  SECTION_AXES,
  type Section,
  type SectionAxis,
} from "@pe/web-kernel/scene/section";

export function SectionControls({
  view,
  subject,
  padding,
  onChange,
  proximity,
  onEdit,
}: {
  view: SceneView;
  subject: Bounds;
  padding: number;
  onChange: (view: SceneView) => void;
  proximity?: { radiusFt: number; onChange: (radius: number) => void };
  onEdit?: () => void;
}) {
  const section = view.section;
  const current = PRESETS.find((p) => p.value === view.preset)!;
  const setSection = (next: SceneSection | null) => onChange({ ...view, section: next });
  const plane = (axis: SectionAxis): Section => ({
    kind: "plane",
    axis,
    keep: section?.kind === "plane" ? section.keep : "below",
    offset: (limitsOf(subject, axis)[0] + limitsOf(subject, axis)[1]) / 2,
  });
  const presets = useCollection<(typeof PRESETS)[number]>({
    nodes: PRESETS.map((item) => ({ key: item.value, item })),
    text: (p) => p.label,
    selected: new Set([view.preset]),
    onPick: (key) =>
      onChange({
        preset: key as SceneView["preset"],
        section: key === "nearby-structure" ? fitSection(subject, padding) : section,
      }),
  });
  return (
    <div className="flex flex-col items-start gap-1" data-section-controls="">
      <div className="flex flex-wrap items-center gap-1">
        <Menu
          of={presets}
          label="Context preset"
          row={(p) => ({ title: p.label, sub: p.title })}
          trigger={(t) => (
            <Button {...t} label={`Context preset: ${current.label}`} aria-haspopup="listbox">
              {current.label} ▾
            </Button>
          )}
        />
        {onEdit && (
          <Button label="Edit bent section" onPress={onEdit}>
            Bent cut
          </Button>
        )}
        <Button
          kind="quiet"
          label="Section to subject"
          pressed={section?.kind === "box"}
          onPress={() => setSection(fitSection(subject, padding))}
        />
        <Button
          kind="quiet"
          label="Plane cut"
          pressed={section?.kind === "plane"}
          onPress={() => setSection(section?.kind === "plane" ? null : plane("z"))}
        >
          Plane
        </Button>
        {section && (
          <Button kind="quiet" label="Clear section" onPress={() => setSection(null)}>
            Clear
          </Button>
        )}
      </div>
      {proximity && (
        <span className="flex items-center gap-1">
          Nearby
          <Feet
            key={proximity.radiusFt}
            label="Nearby radius in feet"
            value={proximity.radiusFt}
            step={1}
            min={0}
            max={64}
            onCommit={proximity.onChange}
          />
        </span>
      )}
      {section?.kind === "plane" && (
        <div className="flex items-center gap-1">
          <Switcher
            label="Section plane axis"
            value={section.axis}
            onChange={(axis) => setSection(plane(axis))}
            options={SECTION_AXES.map((value) => ({
              value,
              label: value.toUpperCase(),
              hint: `Cut perpendicular to ${value.toUpperCase()}`,
            }))}
          />
          <Feet
            key={`${section.axis}:${section.offset}`}
            label="Plane offset in feet"
            value={section.offset}
            step={0.25}
            onCommit={(offset) => setSection({ ...section, offset })}
          />
          <Button
            kind="quiet"
            label="Flip kept side"
            onPress={() =>
              setSection({ ...section, keep: section.keep === "below" ? "above" : "below" })
            }
          >
            Keep {section.keep}
          </Button>
        </div>
      )}
    </div>
  );
}

/** A feet field: Enter or blur commits a finite value inside its bounds; anything else is dropped. */
function Feet(p: {
  label: string;
  value: number;
  step: number;
  min?: number;
  max?: number;
  onCommit: (feet: number) => void;
}) {
  return (
    <span className="flex w-28 items-center gap-1">
      <Input
        type="number"
        className="font-mono"
        aria-label={p.label}
        {...{ defaultValue: p.value, step: p.step, min: p.min, max: p.max }}
        onBlur={(e) => {
          const feet = e.currentTarget.valueAsNumber;
          if (Number.isFinite(feet) && feet >= (p.min ?? -Infinity) && feet <= (p.max ?? Infinity))
            p.onCommit(feet);
        }}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
      ft
    </span>
  );
}

type Handle = { axis: SectionAxis; side: "min" | "max"; at: number[]; label: string };
function sectionHandles(section: Section, subject: Bounds): Handle[] {
  const bounds = section.kind === "box" ? section.bounds : subject;
  const centre = SECTION_AXES.map((axis) => {
    const [a, b] = limitsOf(bounds, axis);
    return (a + b) / 2;
  });
  return SECTION_AXES.flatMap((axis, i) => {
    if (section.kind === "plane")
      return section.axis === axis
        ? [
            {
              axis,
              side: "max" as const,
              at: centre.map((n, j) => (i === j ? section.offset : n)),
              label: `${axis.toUpperCase()} cut`,
            },
          ]
        : [];
    return (["min", "max"] as const).map((side, n) => ({
      axis,
      side,
      at: centre.map((v, j) => (i === j ? limitsOf(bounds, axis)[n]! : v)),
      label: `${axis.toUpperCase()}${side === "min" ? "−" : "+"}`,
    }));
  });
}

function moveSectionFace(
  section: Section,
  handle: Pick<Handle, "axis" | "side">,
  offset: number,
): Section {
  if (section.kind === "plane") return { ...section, offset };
  const suffix = handle.axis.toUpperCase() as "X" | "Y" | "Z";
  const [lo, hi] = limitsOf(section.bounds, handle.axis);
  return {
    ...section,
    bounds: {
      ...section.bounds,
      [`${handle.side}${suffix}`]:
        handle.side === "min" ? Math.min(offset, hi - 0.01) : Math.max(offset, lo + 0.01),
    },
  };
}

/** Face motion previews locally; only pointer release publishes the authored section to Page. */
export function SectionHandles({
  section,
  subject,
  project,
  onPreview,
  onCommit,
}: {
  section: Section;
  subject: Bounds;
  project: Project;
  onPreview: (section: Section | undefined) => void;
  onCommit: (section: Section) => void;
}): ReactNode {
  const drag = useRef<{
    id: number;
    section: Section;
    handle: Handle;
    x: number;
    y: number;
    dx: number;
    dy: number;
    next: Section;
  } | null>(null);
  const end = (e: PointerEvent, cancel = false) => {
    const own = drag.current;
    if (!own || own.id !== e.pointerId) return;
    drag.current = null;
    if (cancel) onPreview(undefined);
    else onCommit(own.next);
  };
  return (
    <div className="pointer-events-none absolute inset-0" aria-label="Section faces">
      {sectionHandles(section, subject).map((handle) => {
        const at = project(handle.at);
        if (!at) return null;
        const axis = SECTION_AXES.indexOf(handle.axis);
        const next = project(handle.at.map((n, i) => (i === axis ? n + 1 : n)));
        const dx = next ? next[0] - at[0] : 0,
          dy = next ? next[1] - at[1] : 0;
        const edgeOn = dx * dx + dy * dy < 0.04;
        return (
          <span
            key={handle.label}
            className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2"
            style={{ left: at[0], top: at[1] }}
          >
            <Button
              label={`Drag section ${handle.label}; arrow keys adjust by 0.25 feet`}
              onPointerDown={(e) => {
                if (e.button !== 0 || edgeOn) return;
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.setPointerCapture(e.pointerId);
                drag.current = {
                  id: e.pointerId,
                  section,
                  handle,
                  x: e.clientX,
                  y: e.clientY,
                  dx,
                  dy,
                  next: section,
                };
              }}
              onPointerMove={(e) => {
                const own = drag.current;
                if (!own || own.id !== e.pointerId) return;
                const delta =
                  ((e.clientX - own.x) * own.dx + (e.clientY - own.y) * own.dy) /
                  (own.dx * own.dx + own.dy * own.dy);
                own.next = moveSectionFace(own.section, own.handle, own.handle.at[axis]! + delta);
                onPreview(own.next);
              }}
              onPointerUp={(e) => end(e)}
              onPointerCancel={(e) => end(e, true)}
              onLostPointerCapture={(e) => end(e, true)}
              // Capture: the stage binds Escape on its own element, which a bubbling stop would miss.
              onKeyDownCapture={(e) => {
                if (e.altKey || e.ctrlKey || e.metaKey) return;
                if (!["ArrowLeft", "ArrowDown", "ArrowRight", "ArrowUp", "Escape"].includes(e.key))
                  return;
                e.preventDefault();
                e.stopPropagation();
                if (e.key === "Escape") {
                  drag.current = null;
                  onPreview(undefined);
                  return;
                }
                onCommit(
                  moveSectionFace(
                    section,
                    handle,
                    handle.at[axis]! + (["ArrowLeft", "ArrowDown"].includes(e.key) ? -0.25 : 0.25),
                  ),
                );
              }}
            >
              {handle.label}
            </Button>
          </span>
        );
      })}
    </div>
  );
}
