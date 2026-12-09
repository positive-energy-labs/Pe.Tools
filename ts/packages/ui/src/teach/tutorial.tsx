/**
 * The Foldout manual (COHESION 2, Teach spec cuts): regions measured from what the page declares,
 * drawn as one sheet beside the tool whose body is list's `List`. Choosing a region never operates
 * the workspace; the only mark on the tool is a ring painted by a stylesheet.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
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
const rel = (r: DOMRect, o: DOMRect): Rect => ({
  x: r.x - o.x,
  y: r.y - o.y,
  width: r.width,
  height: r.height,
});
const ZERO = { x: 0, y: 0, width: 0, height: 0 };
const NONE: Found = { regions: [], unnamed: 0, size: ZERO };

const nameOf = (el: Element) =>
  el.getAttribute("aria-label") ??
  el.ownerDocument.getElementById(el.getAttribute("aria-labelledby") ?? "")?.textContent ??
  null;

/**
 * `[data-teach]` regions under `root` in document order, measured once per frame by one observer
 * and only while `on`. A folded region (inside pane's `[data-folded]`) stays listed at the lip's
 * rect; one hidden without a fold drops out; a zero rect never replaces the last real one. Named
 * controls come from write's registry, located by their `command`; gestures from the declaration.
 */
export function useRegions(root: Element | null, on: boolean, gestures: Gestures = {}): Found {
  const [found, setFound] = useState(NONE);
  const [last, said] = [useRef(new Map<string, Rect>()), useRef(gestures)];
  said.current = gestures;
  useEffect(() => {
    if (!root || !on) return;
    const seen = new Set<Element>();
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = root.getBoundingClientRect();
      const live = commands();
      let unnamed = 0;
      const regions = [...root.querySelectorAll<HTMLElement>("[data-teach]")].flatMap(
        (el): Region[] => {
          const [id, label, fold] = [el.dataset.teach!, nameOf(el), el.closest("[data-folded]")];
          if (!label) return (unnamed++, []);
          if (!fold && !el.checkVisibility()) return [];
          if (!seen.has(el)) ro.observe((seen.add(el), el)); // observing twice re-fires forever
          const r = (fold ?? el).getBoundingClientRect();
          if (r.width && r.height) last.current.set(id, rel(r, box));
          const refusal = el.dataset.refusal;
          const controls = live.flatMap((c) => {
            const at = el.querySelector(`[command="${c.name}"]`);
            const keys = at?.getAttribute("aria-keyshortcuts")?.split(" ") ?? [];
            return at ? [{ ...c, keys }] : [];
          });
          const state = fold ? "folded" : refusal ? "unavailable" : "shown";
          const purpose = el.getAttribute("aria-description") ?? undefined;
          const [gestures, rect] = [said.current[id] ?? [], last.current.get(id) ?? ZERO];
          return [{ id, label, purpose, state, refusal, controls, gestures, rect }];
        },
      );
      setFound({ regions, unnamed, size: rel(box, box) });
    };
    const ro = new ResizeObserver(() => (frame ||= requestAnimationFrame(measure)));
    ro.observe(root);
    return () => (cancelAnimationFrame(frame), ro.disconnect());
  }, [root, on]);
  return on ? found : NONE;
}

type Row = { key: string; term: ReactNode; text: string; refusal?: string | null };
const Rows = (p: { label: string; rows: readonly Row[] }) =>
  p.rows.length > 0 && (
    <section aria-label={p.label} className="border-t border-line p-gutter">
      <h2 className="caps text-ink-2">{p.label}</h2>
      <dl>
        {p.rows.map((r) => (
          <div key={r.key} className={`flex gap-2 ${r.refusal ? "text-ink-2" : ""}`}>
            <dt className="flex gap-1">{r.term}</dt>
            <dd>{r.refusal ? `${r.text}: ${r.refusal}` : r.text}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
const controlRow = (c: Control): Row => ({
  key: c.name,
  text: c.label,
  refusal: c.refusal,
  term: c.keys.map((k) => <Key key={k} chord={k} />),
});
const gestureRow = (g: Gesture): Row => ({
  key: g.pointer + g.keys,
  term: <Key {...g} />,
  text: g.label,
});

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
  const twice = new Set(
    all.filter((c, i) => all.findIndex((d) => d.name === c.name) < i).map((c) => c.name),
  );
  const shared = [...twice].map((n) => all.find((c) => c.name === n)!);
  const row = (r: Region) => ({
    title: `${regions.indexOf(r) + 1} ${r.label}`,
    meta: r.state === "shown" ? undefined : (r.refusal ?? r.state),
  });
  const { width: w, height: h } = found.size;
  return (
    <div
      {...{ id: p.id, popover: "manual", role: "dialog" }}
      aria-label="How this tool works"
      className="inset-y-0 start-auto end-0 m-0 flex h-full w-96 max-w-full flex-col overflow-auto bg-(--page) shadow-(--shadow-float)"
      onBeforeToggle={(e) =>
        e.newState === "open" && (back.current = document.activeElement as HTMLElement)
      }
      onToggle={(e) => {
        const [open, sheet, at] = [e.newState === "open", e.currentTarget, document.activeElement];
        setOpen(open);
        if (open) sheet.querySelector<HTMLElement>("[role=listbox]")?.focus();
        // Focus left in the closed sheet, or dropped to the body, goes back where it was.
        else if (sheet.contains(at) || at === document.body)
          back.current?.focus({ preventScroll: true });
      }}
      onKeyDown={(e) => e.key === "Escape" && e.currentTarget.hidePopover()}
    >
      {open && at && (
        <style>{`:is([data-teach="${CSS.escape(at.id)}"],[data-folded]:has([data-teach="${CSS.escape(at.id)}"])){outline:2px dashed var(--ink)}`}</style>
      )}
      <svg
        aria-hidden
        viewBox={`0 0 ${w} ${h}`}
        className="m-gutter flex-none border border-line fill-current text-ink-2"
        style={{ fontSize: w / 24 }}
      >
        {found.regions.map((r) => (
          <rect
            key={r.id}
            {...r.rect}
            fill={r === at ? "var(--select)" : "none"}
            stroke="var(--line-2)"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {found.regions.map((r, i) => (
          <text key={r.id} x={r.rect.x} y={r.rect.y + w / 24}>
            {i + 1}
          </text>
        ))}
      </svg>
      <div className="h-48 flex-none">
        <List of={of} label="Regions" row={row} />
      </div>
      {at && (
        <>
          {at.purpose && <p className="p-gutter">{at.purpose}</p>}
          <Rows
            label={at.label}
            rows={[
              ...at.controls.filter((c) => !twice.has(c.name)).map(controlRow),
              ...at.gestures.map(gestureRow),
            ]}
          />
        </>
      )}
      <Rows label="Shared controls" rows={shared.map(controlRow)} />
    </div>
  );
}
