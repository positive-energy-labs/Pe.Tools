/**
 * What both variants share and is not on trial: the page frame, the hover-reach context, the
 * sibling inspector rail, the switcher pill and the LOC HUD. Each variant mounts its controls
 * strip, settings pane and grid into this frame.
 */
import "./spike.css";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { mark, reachScope } from "@pe/ui/teach";
import { setTheme, useScheme } from "@pe/ui/ground";
import { COLUMNS, COL_INDEX, PINNED, useWorkState, work, type Row } from "./shared-work";
import { LOC } from "./loc";

export type Variant = "uisdk" | "native";
export const VARIANTS: { id: Variant; letter: string; name: string }[] = [
  { id: "uisdk", letter: "A", name: "Vercel UI SDK" },
  { id: "native", letter: "B", name: "Chromium Native + Clean-Room" },
];

/* ------------------------------------------------------------- reach */

interface Reach {
  subject: string | null;
  setSubject: (key: string | null) => void;
  /** The grid's active row, for the inspector card when nothing is hovered. */
  active: string | null;
  setActive: (rowId: string | null) => void;
}
const ReachContext = createContext<Reach>({
  subject: null,
  setSubject() {},
  active: null,
  setActive() {},
});
export const useReach = () => use(ReachContext);
export const subjectOf = (row: Row) => row.id;

/* ------------------------------------------------------------- frame */

export function SpikeFrame({
  variant,
  onVariant,
  controls,
  settings,
  grid,
}: {
  variant: Variant;
  onVariant: (v: Variant) => void;
  controls: ReactNode;
  settings: ReactNode;
  grid: ReactNode;
}) {
  const [subject, setSubject] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const reach = useMemo<Reach>(
    () => ({ subject, setSubject, active, setActive }),
    [subject, active],
  );
  // One delegated reach writer per surface (teach's `reachScope`): hovering a grid row or a subject
  // chip inside an open popover both report through here. Popups render in the top layer but stay
  // DOM children of the surface, so the delegated listener still hears them.
  const scope = useCallback(reachScope(setSubject), []);
  const meta = VARIANTS.find((v) => v.id === variant)!;
  return (
    <ReachContext.Provider value={reach}>
      <section
        ref={scope}
        data-spike={variant}
        data-url-settled=""
        className="spike flex h-dvh min-h-0 min-w-0 flex-col"
        aria-label={`UI spike, variant ${meta.letter}`}
      >
        <header className="spike-head">
          <h1 className="font-serif text-head">
            Parameters <span className="spike-head-letter">{meta.letter}</span>
          </h1>
          <p className="spike-head-sub">
            {meta.name} · 350 elements · Work <RevBadge />
          </p>
          <div className="spike-controls">{controls}</div>
        </header>
        <div className="spike-body">
          <div className="spike-main">
            <div className="spike-settings" data-ground="artifact">
              {settings}
            </div>
            <div className="spike-grid-slot">{grid}</div>
          </div>
          <Inspector />
        </div>
        <Switcher variant={variant} onVariant={onVariant} />
      </section>
    </ReachContext.Provider>
  );
}

function RevBadge() {
  const rev = useWorkState().rev;
  return <code className="spike-rev">r{rev}</code>;
}

/* --------------------------------------------------------- inspector */

function Inspector() {
  const s = useWorkState();
  const { subject, active } = useReach();
  const rowId = subject && s.rowIndex[subject] !== undefined ? subject : active;
  const row = rowId ? s.rows[s.rowIndex[rowId]!] : undefined;
  const staged = work.stagedCount();
  const drift = work.driftCount();
  return (
    <aside className="spike-rail" data-ground="artifact" aria-label="Subject inspector">
      <h2 className="spike-rail-title">Subject</h2>
      {row ? (
        <SubjectCard row={row} />
      ) : (
        <p className="spike-empty">Hover or select a row to inspect it.</p>
      )}
      <h2 className="spike-rail-title">MEP summary</h2>
      <dl className="spike-sums">
        <div>
          <dt>Staged</dt>
          <dd className={staged ? "font-semibold" : ""}>{staged}</dd>
        </div>
        <div>
          <dt>Drift</dt>
          <dd data-tone={drift ? "alarm" : undefined}>{drift}</dd>
        </div>
        <div>
          <dt>Undo</dt>
          <dd>{s.undo.length}</dd>
        </div>
        <div>
          <dt>Redo</dt>
          <dd>{s.redo.length}</dd>
        </div>
      </dl>
      <h2 className="spike-rail-title">Pinned subjects</h2>
      <ul className="spike-pinned" aria-label="Pinned subjects">
        {PINNED.map((i) => {
          const r = s.rows[i]!;
          const lit = subject === r.id ? "hover" : active === r.id ? "selected" : null;
          return (
            <li key={r.id} {...mark(r.id, lit)} data-pinned-row={r.id}>
              <span className="font-mono">{r.cells[0]!.work}</span>
              <span className="spike-pinned-family">{r.family}</span>
              <span className="font-mono tabular-nums">{r.cells[COL_INDEX.airflow]!.work} CFM</span>
            </li>
          );
        })}
      </ul>
      {s.held && (
        <div className="spike-held" role="alert">
          <strong>Held act · Synchronize</strong>
          <p>{s.held.reason}</p>
          <div className="spike-row-actions">
            <button
              type="button"
              className="spike-btn"
              data-commit
              onClick={() => void work.releaseHeld()}
            >
              Release (person)
            </button>
            <button type="button" className="spike-btn" onClick={() => work.dropHeld()}>
              Withdraw
            </button>
          </div>
        </div>
      )}
      <h2 className="spike-rail-title">Log</h2>
      <ol className="spike-log" aria-label="Work log">
        {s.log.slice(0, 8).map((line) => (
          <li key={line.at + line.text} data-tone={line.tone}>
            {line.text}
          </li>
        ))}
      </ol>
    </aside>
  );
}

function SubjectCard({ row }: { row: Row }) {
  const staged = row.cells.filter((c) => c.by).length;
  const drift = row.cells.filter((c) => c.driftedFrom !== null);
  return (
    <div className="spike-card" {...mark(row.id, null)}>
      <div className="spike-card-head">
        <span className="font-serif text-title">{row.cells[0]!.work}</span>
        <span className="spike-card-kind">{row.family}</span>
      </div>
      <dl className="spike-card-grid">
        {COLUMNS.slice(1, 7).map((c) => {
          const cell = row.cells[COL_INDEX[c.key]]!;
          return (
            <div key={c.key}>
              <dt>{c.label}</dt>
              <dd
                className={`font-mono tabular-nums${cell.by ? " font-semibold" : ""}`}
                data-by={cell.by ?? undefined}
              >
                {cell.work}
                {c.unit ? <span className="spike-unit"> {c.unit}</span> : null}
              </dd>
            </div>
          );
        })}
      </dl>
      <p className="spike-card-foot">
        {row.locked ? <span data-tone="caution">Locked workset · </span> : null}
        {staged ? <span>{staged} staged · </span> : <span>Agrees with Revit · </span>}
        {drift.length ? (
          <span data-tone="alarm">Revit has {drift.map((c) => c.revit).join(", ")}</span>
        ) : (
          <span>no drift</span>
        )}
      </p>
    </div>
  );
}

/* ----------------------------------------------------------- switcher */

function Switcher({ variant, onVariant }: { variant: Variant; onVariant: (v: Variant) => void }) {
  const scheme = useScheme();
  const i = VARIANTS.findIndex((v) => v.id === variant);
  const step = useCallback(
    (d: number) => onVariant(VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length]!.id),
    [i, onVariant],
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = t?.closest(
        "input, textarea, [contenteditable], [role=grid], [role=dialog], [role=menu], [role=listbox], [popover], dialog",
      );
      if (typing || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowLeft") step(-1);
      if (e.key === "ArrowRight") step(1);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [step]);
  if (!import.meta.env.DEV) return null;
  const a = LOC.uisdk;
  const b = LOC.native;
  return (
    <nav className="spike-pill" aria-label="Variant switcher">
      <button type="button" aria-label="Previous variant" onClick={() => step(-1)}>
        ←
      </button>
      {VARIANTS.map((v) => (
        <button
          key={v.id}
          type="button"
          aria-pressed={v.id === variant}
          onClick={() => onVariant(v.id)}
        >
          <b>{v.letter}</b> — {v.name}
        </button>
      ))}
      <button type="button" aria-label="Next variant" onClick={() => step(1)}>
        →
      </button>
      <span className="spike-pill-sep" />
      <button
        type="button"
        onClick={() => setTheme(scheme === "dark" ? "light" : "dark")}
        aria-label="Toggle light or dark"
      >
        {scheme === "dark" ? "Light" : "Dark"}
      </button>
      <button type="button" onClick={() => work.simulateDrift()}>
        Simulate Revit Drift
      </button>
      <button type="button" onClick={() => work.simulatePea()}>
        Simulate Pea Edit
      </button>
      <button type="button" onClick={() => void work.undo()}>
        Undo
      </button>
      <button type="button" onClick={() => void work.redo()}>
        Redo
      </button>
      <span className="spike-pill-sep" />
      <span
        className="spike-hud"
        title="Production lines in each variant folder, counted from source at build time"
      >
        <span>
          A <b>{a.lines}</b>L/{a.files}f
        </span>
        <span>
          B <b>{b.lines}</b>L/{b.files}f
        </span>
      </span>
    </nav>
  );
}
