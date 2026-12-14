/**
 * The Foldout manual (COHESION 2, Teach spec cuts): regions measured from what the page declares,
 * drawn as one sheet beside the tool whose body is list's `List`. Choosing a region never operates
 * the workspace; the only mark on the tool is a ring painted by a stylesheet.
 */
import { useEffect, useRef, useState } from "react";
import { List, useCollection } from "../list/index.tsx";
import { commands } from "../write/command.ts";
import { Key, type Gesture } from "./mark.tsx";

export type Rect = { x: number; y: number; width: number; height: number }; // relative to root
export type Control = ReturnType<typeof commands>[number] & { keys: readonly string[] };
export type Region = {
  id: string;
  label: string;
  purpose?: string;
  rect: Rect;
  state: "shown" | "folded" | "unavailable";
  refusal?: string;
  controls: readonly Control[];
  gestures: readonly Gesture[];
};
type Gestures = Readonly<Record<string, readonly Gesture[]>>;
type Found = { regions: readonly Region[]; unnamed: number; size: Rect };
const ZERO = { x: 0, y: 0, width: 0, height: 0 };
const NONE: Found = { regions: [], unnamed: 0, size: ZERO };

/**
 * `[data-teach]` regions under `root` in document order, measured once per frame by one observer
 * and only while `on`. A folded region (inside pane's `[data-folded]`) stays listed at the lip's
 * rect; one hidden without a fold drops out; a zero rect never replaces the last real one. Named
 * controls come from write's registry, located by their `command`; gestures from the declaration.
 */
export function useRegions(root: Element | null, on: boolean, gestures: Gestures = {}): Found {
  const [found, setFound] = useState(NONE);
  const last = useRef(new Map<string, Rect>());
  const said = useRef(gestures);
  said.current = gestures;

  useEffect(() => {
    if (!root || !on) return;
    const seen = new Set<Element>();
    let frame = 0;

    const measure = () => {
      frame = 0;
      const bounds = root.getBoundingClientRect();
      const live = commands();
      const rel = ({ x, y, width, height }: DOMRect) => ({
        x: x - bounds.x,
        y: y - bounds.y,
        width,
        height,
      });
      let unnamed = 0;
      const all = [...root.querySelectorAll<HTMLElement>("[data-teach]")];
      const regions: Region[] = [];

      for (const el of all) {
        const id = el.dataset.teach ?? "";
        const refusal = el.dataset.refusal;
        const fold = el.closest("[data-folded]");
        const purpose = el.getAttribute("aria-description") ?? undefined;
        const labelledById = el.getAttribute("aria-labelledby");
        const label =
          el.getAttribute("aria-label") ??
          (labelledById ? document.getElementById(labelledById)?.textContent : null);
        if (!label) {
          unnamed++;
          continue;
        }
        if (!fold && !el.checkVisibility()) continue;
        if (!seen.has(el)) {
          seen.add(el);
          ro.observe(el); // observing twice re-fires forever
        }
        const rect = (fold ?? el).getBoundingClientRect();
        if (rect.width && rect.height) {
          last.current.set(id, rel(rect));
        }
        const controls: Control[] = [];
        for (const cmd of live) {
          const controlEl = el.querySelector(`[command="${cmd.name}"]`);
          if (!controlEl) continue;
          const shortcutAttr = controlEl.getAttribute("aria-keyshortcuts");
          controls.push({
            ...cmd,
            keys: shortcutAttr?.split(" ") ?? [],
          });
        }
        const state = fold ? "folded" : refusal ? "unavailable" : "shown";
        regions.push({
          id,
          label,
          purpose,
          state,
          refusal,
          controls,
          gestures: said.current[id] ?? [],
          rect: last.current.get(id) ?? ZERO,
        });
      }

      setFound({ regions, unnamed, size: bounds });
    };

    const ro = new ResizeObserver(() => {
      if (!frame) {
        frame = requestAnimationFrame(measure);
      }
    });
    ro.observe(root);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [root, on]);

  return on ? found : NONE;
}

/** A labelled run of key rows; a refused control reads muted with its refusal. */
type Glyph = Parameters<typeof Key>[0];
type Row = readonly [string, readonly Glyph[], string, (string | null)?];
const glyph = (k: Glyph, i: number) => <Key key={i} {...k} />;
const Rows = (p: { label: string; rows: readonly Row[] }) =>
  p.rows.length > 0 && (
    <section aria-label={p.label} className="border-t border-line p-gutter">
      <h2 className="caps text-ink-2">{p.label}</h2>
      <dl>
        {p.rows.map(([key, keys, text, refusal]) => (
          <div key={key} className={`flex gap-2 ${refusal ? "text-ink-2" : ""}`}>
            <dt className="flex gap-1">{keys.map(glyph)}</dt>
            <dd>{refusal ? `${text}: ${refusal}` : text}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
/**
 * The miniature's region numbers, `em` tall: each starts at its region's corner and steps inline past
 * any earlier number it would cover, so coincident or nested regions never stack their numbers.
 */
const numbers = (rects: readonly Rect[], em: number) =>
  rects.reduce<Rect[]>((placed, r, i) => {
    const box = { x: r.x, y: r.y, width: em * (0.6 * String(i + 1).length + 0.3), height: em };
    for (let hit; (hit = placed.find((p) => overlaps(p, box))); ) box.x = hit.x + hit.width;
    return [...placed, box];
  }, []);
const asRow = (c: Control): Row => [c.name, c.keys.map((chord) => ({ chord })), c.label, c.refusal];

/**
 * The `Alt+/` guide, a held sheet at the window's inline end; the frame opens it by `id` and binds
 * the chord. Escape closes it and focus returns to where it was. `declared` regions draw until the
 * first measure; controls named in two regions list once, as shared.
 */
export function Tutorial(p: {
  id: string;
  root: Element | null;
  gestures?: Gestures;
  declared?: readonly Region[];
}) {
  const [[open, setOpen], [pick, setPick]] = [useState(false), useState<string | null>(null)];
  const back = useRef<HTMLElement>(null);
  const found = useRegions(p.root, open, p.gestures);
  const regions = found.regions.length ? found.regions : (p.declared ?? []);
  const nodes = regions.map((r) => ({ key: r.id, item: r }));
  const of = useCollection({ nodes, text: (r) => r.label, onPick: setPick });
  const at = regions.find((r) => r.id === pick) ?? regions[0];
  const all = regions.flatMap((r) => r.controls);
  const twice = (c: Control) => all.filter((d) => d.name === c.name).length > 1;
  const shared = [...new Map(all.filter(twice).map((c) => [c.name, c])).values()];
  const row = (r: Region) => ({
    title: `${regions.indexOf(r) + 1} ${r.label}`,
    meta: r.state === "shown" ? undefined : (r.refusal ?? r.state),
  });
  const ring = at && `[data-teach="${CSS.escape(at.id)}"]`;
  const em = found.size.width / 24;
  const placed = numbers(
    found.regions.map((r) => r.rect),
    em,
  );
  return (
    <div
      {...{ id: p.id, popover: "manual", role: "dialog" }}
      aria-label="How this tool works"
      className="inset-y-0 start-auto end-0 m-0 h-full w-96 max-w-full flex-col overflow-auto bg-(--page) shadow-(--shadow-float) open:flex"
      onToggle={(e) => {
        const [open, sheet, at] = [e.newState === "open", e.currentTarget, document.activeElement];
        setOpen(open);
        // The toggle event runs after the sheet shows, before anything in it takes focus.
        if (open) back.current = at as HTMLElement;
        const to = open ? sheet.querySelector<HTMLElement>("[role=listbox]") : back.current;
        // Focus left in the closed sheet, or dropped to the body, goes back where it was.
        if (open || sheet.contains(at) || at === document.body) to?.focus({ preventScroll: true });
      }}
      // Capture: the sheet holding focus owns Escape before a page-wide binding (the stage's) eats it.
      onKeyDownCapture={(e) => e.key === "Escape" && e.currentTarget.hidePopover()}
    >
      {open && ring && (
        <style>{`:is(${ring},[data-folded]:has(${ring})){outline:2px dashed var(--ink)}`}</style>
      )}
      <svg
        aria-hidden
        viewBox={`0 0 ${found.size.width} ${found.size.height}`}
        className="m-gutter aspect-16/9 flex-none border border-line fill-current text-ink-2 [dominant-baseline:hanging] [&_rect]:stroke-(--line-2) [&_rect]:[vector-effect:non-scaling-stroke]"
        style={{ fontSize: em }}
      >
        {found.regions.map((r, i) => (
          <g key={r.id}>
            <rect {...r.rect} fill={r === at ? "var(--select)" : "none"} />
            <text x={placed[i]!.x} y={placed[i]!.y}>
              {i + 1}
            </text>
          </g>
        ))}
      </svg>
      <div className="h-48 flex-none">
        <List of={of} label="Regions" row={row} />
      </div>
      {at?.purpose && <p className="p-gutter">{at.purpose}</p>}
      {at && (
        <Rows
          label={at.label}
          rows={[
            ...at.controls.filter((c) => !twice(c)).map(asRow),
            ...at.gestures.map((g) => [g.pointer + g.keys, [g], g.label] as Row),
          ]}
        />
      )}
      <Rows label="Shared controls" rows={shared.map(asRow)} />
    </div>
  );
}
