import { ChevronDown } from "lucide-react";
import { Command, type CommandGroup, type CommandItem } from "@pe/kit/lang/command";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/kit/lang/popover";
import { token } from "@pe/kit/lib/token";
import { useMemo, useState } from "react";
import { levelExtents, levelNames, type SceneLevels } from "./levels";
import type { Bounds } from "@pe/web-kernel/scene/types";
import type { Project, Size } from "@pe/web-kernel/scene/projection";

// Link names need not distinguish repeated placements of the same house file.
const sourceName = (source: SceneLevels["sources"][number]) =>
  source.linkInstanceId == null ? source.name : `${source.name} · ${source.linkInstanceId}`;

export function LevelMarks({
  levels,
  bounds,
  project,
  size,
}: {
  levels: SceneLevels;
  bounds: Bounds;
  project: Project;
  size: Size;
}) {
  const marks = levelExtents(levels, bounds)
    .flatMap(({ plane, index, corners, z }) => {
      const points = corners
        .map((c) => project(c))
        .filter((p) => p !== null)
        .filter((p) => p[0] >= 0 && p[0] <= size.width && p[1] >= 0 && p[1] <= size.height)
        .sort((a, b) => a[0] - b[0]);
      return points[0] ? [{ plane, index, at: points[0], z }] : [];
    })
    .sort((a, b) => a.at[1] - b.at[1]);
  let lastY = -Infinity;
  return (
    <g aria-label="model levels" className="t-small text-ink-2" fill={token("ink-2")}>
      {marks.map(({ plane, index, at, z }) => {
        // Close datums retain their tick; the inventory carries every name without collisions.
        const labelled = at[1] - lastY >= 24;
        if (labelled) lastY = at[1];
        return (
          <g key={index} data-level-plane={index} data-level-z={z}>
            <path d={`M${at[0] - 6} ${at[1]}h12`} stroke="currentColor" />
            {labelled && (
              <text x={at[0] + 9} y={at[1] - 4}>
                {levelNames(plane)} <tspan className="face-mono">{z.toFixed(2)} ft</tspan>
              </text>
            )}
          </g>
        );
      })}
    </g>
  );
}

/** The full inventory is fixed at the picture root, including distant and stray datums. */
export function LevelReadout({
  levels,
  bounds,
  pending = false,
}: {
  levels: SceneLevels | null;
  bounds: Bounds | null;
  pending?: boolean;
}) {
  const rows = useMemo(
    () =>
      levels?.planes
        .flatMap((plane, index) =>
          plane.members.map((member) => ({
            key: `${member.source}:${member.elementId}`,
            name: member.name,
            source: [sourceName(levels.sources[member.source]!), member.scope?.name]
              .filter(Boolean)
              .join(" / "),
            plane: index,
            elevation: plane.point[2]!,
            status: "loaded",
            outside: !!bounds && (plane.point[2]! < bounds.minZ || plane.point[2]! > bounds.maxZ),
          })),
        )
        .concat(
          levels.sources
            .filter((s) => s.status !== "loaded")
            .map((s) => ({
              key: `source:${s.source}`,
              name: s.name,
              source: sourceName(s),
              plane: -1,
              elevation: NaN,
              status: s.status,
              outside: false,
            })),
        ) ?? [],
    [levels, bounds],
  );
  const [open, setOpen] = useState(false);
  const groups = useMemo<CommandGroup<CommandItem>[]>(() => {
    const map = new Map<string, CommandItem[]>();
    for (const r of rows) {
      const list = map.get(r.source) ?? [];
      list.push({
        value: r.key,
        label: r.name,
        keywords: [r.source],
        meta:
          r.status === "loaded" ? (
            <span className="face-mono">{r.elevation.toFixed(2)} ft</span>
          ) : (
            r.status
          ),
        sub: r.outside ? "Outside picture height" : undefined,
        lines: r.outside ? 2 : 1,
      });
      map.set(r.source, list);
    }
    return [...map].map(([source, items]) => ({ key: source, label: source, items }));
  }, [rows]);
  const unloaded = levels?.sources.filter((s) => s.status === "unloaded").length ?? 0;
  const unavailable = levels?.sources.filter((s) => s.status === "unavailable").length ?? 0;
  const unread = levels?.sources.reduce((n, s) => n + s.unavailableLevelIds.length, 0) ?? 0;
  return (
    <div className="flex flex-col items-start gap-1" data-level-readout="">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          kind="framed"
          disabled={!levels}
          aria-haspopup="listbox"
          aria-label="Model levels"
        >
          <span>
            {levels
              ? `Levels · ${levels.planes.reduce((n, p) => n + p.members.length, 0)}`
              : pending
                ? "Reading levels…"
                : "Levels unavailable"}
          </span>
          <ChevronDown aria-hidden className="size-3 shrink-0 text-ink-2" />
        </PopoverTrigger>
        <PopoverContent
          aria-label="Model levels"
          className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
        >
          <Command
            label="Model levels"
            autoFocus
            groups={groups}
            empty="No levels in the model"
            onEscape={() => setOpen(false)}
            onPick={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
      {!!(unloaded || unavailable || unread) && (
        <span className="t-small text-ink-2">
          {[
            unloaded && `${unloaded} sources unloaded`,
            unavailable && `${unavailable} sources unavailable`,
            unread && `${unread} levels unread`,
          ]
            .filter(Boolean)
            .join(" / ")}
        </span>
      )}
    </div>
  );
}
