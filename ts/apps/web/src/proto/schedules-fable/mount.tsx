/**
 * Schedules, cleanroom round 1: four structures over one fixture project and one shared Work.
 *
 * On trial: where live values, portable specs and PDF evidence sit relative to each other, and
 * what the primary affordance is. Deliberately the same in every variant: the fixture, the grid,
 * the cell semantics and the marks (bold yours, pea Pea's, alarm where Revit moved).
 * Stand-ins: the project, Host Work and the parsed PDF pages are fixtures; nothing reaches Revit.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { Surface } from "@pe/ui/pane";
import { useKeys } from "@pe/ui/write";
import { resetWork, undo } from "./model.ts";
import { Timetable } from "./variant-a.tsx";
import { StandardsDesk } from "./variant-b.tsx";
import { ReviewLedger } from "./variant-c.tsx";
import { Loom } from "./variant-d.tsx";
import "./proto.css";

export interface Search {
  readonly variant?: string;
  readonly schedule?: string;
  readonly lens?: string;
  readonly spec?: string;
  readonly change?: string;
}
export interface VariantProps {
  readonly search: Search;
  /** A named move pushes history; `replace` is for the address following the page. */
  readonly go: (patch: Partial<Search>, replace?: boolean) => void;
}

const VARIANTS: readonly { key: string; name: string; Body: ComponentType<VariantProps> }[] = [
  { key: "a", name: "Timetable", Body: Timetable },
  { key: "b", name: "Standards desk", Body: StandardsDesk },
  { key: "c", name: "Review ledger", Body: ReviewLedger },
  { key: "d", name: "Loom", Body: Loom },
];

/** Where an arrow key is the page's own: a field, a grid, a list, an editor, an open overlay. */
const BUSY =
  "input, textarea, select, [contenteditable], [role=grid], [role=listbox], [role=radiogroup], fieldset, .cm-editor, dialog[open], :popover-open";

/**
 * The frame mounts a route its manifest does not name twice: once in Pea's dock and once, inert and
 * unseen, in the tools pane. Registering the route is a shared product file this round does not
 * touch, so only the copy a person can reach draws, and it takes the window below the shell's line
 * as its stage.
 */
export function SchedulesProto(props: VariantProps) {
  const probe = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = probe.current;
    if (!el || el.closest("[inert]")) return;
    setTop(el.closest("[data-r4-desk]")?.getBoundingClientRect().top ?? 0);
  }, []);
  return (
    <div ref={probe} className="contents">
      {top !== null && <Stage {...props} top={top} />}
    </div>
  );
}

function Stage({ search, go, top }: VariantProps & { readonly top: number }) {
  const at = Math.max(
    0,
    VARIANTS.findIndex((v) => v.key === search.variant),
  );
  const { Body } = VARIANTS[at]!;
  const cycle = (by: number) =>
    go({ variant: VARIANTS[(at + by + VARIANTS.length) % VARIANTS.length]!.key });
  useKeys([{ chord: "Mod+Z", label: "Undo the last staged step", run: () => void undo() }]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
      const chord = e.ctrlKey && e.altKey;
      if (!chord && (!plain || (document.activeElement as Element | null)?.closest(BUSY))) return;
      e.preventDefault();
      cycle(e.key === "ArrowLeft" ? -1 : 1);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  return (
    <div className="sf-stage" style={{ insetBlockStart: top }}>
      <Surface>
        <div
          className="sf-root flex min-h-0 min-w-0 flex-1 flex-col"
          data-variant={VARIANTS[at]!.key}
        >
          <Body search={search} go={go} />
        </div>
        {import.meta.env.DEV && (
          <nav className="sf-pill" aria-label="Prototype variants">
            <button type="button" aria-label="Previous variant" onClick={() => cycle(-1)}>
              ←
            </button>
            <span>
              {VARIANTS[at]!.key.toUpperCase()} — {VARIANTS[at]!.name}
            </span>
            <button type="button" aria-label="Next variant" onClick={() => cycle(1)}>
              →
            </button>
            <button
              type="button"
              aria-label="Reset the fixture Work"
              title="Reset the fixture Work"
              onClick={resetWork}
            >
              ↺
            </button>
          </nav>
        )}
      </Surface>
    </div>
  );
}
