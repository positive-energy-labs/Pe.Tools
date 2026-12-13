/**
 * View 2 · Year-Latitude Chart + Signal Chain Wire Adapters (Fable C + Neon C fusion).
 *
 * Latitude = Revit year (2027 / 2026 / 2025 / 2024 / ?, plus any live year dynamically), so an
 * upgrade course visibly crosses a latitude band upward.
 * Fused with Neon C's bottom Signal Chain inline wire adapters (`Source ── [UPGRADE: ASK] ──
 * [LINKS: REFUSE] ──▶ Engine`) and right Soundings panel with 1-click refusal quick-fixes.
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pane, Split } from "@pe/ui/pane";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Chip, Empty } from "@pe/ui/write";
import {
  answer,
  docsOf,
  planOpen,
  runnable,
  sessionLabel,
  type Facet,
  type FlagKey,
  type OpenAsk,
  type OpenPlan,
  type QuickFix,
  type Session,
  type Source,
  type World,
} from "./model.ts";
import { Cli, DocDetail, DocStateWord, FacetMenu, Health, RefusalNote } from "./parts.tsx";
import { useDesk } from "./store.tsx";

const ROW = 28;
const HEAD = 30;
const LEFT = 310;
const RIGHT = 370;
const PAD = 12;

type RightRow =
  | { kind: "session"; key: string; session: Session }
  | { kind: "doc"; key: string; openId: string; session: Session }
  | { kind: "slip"; key: string; year: number }
  | { kind: "note"; key: string; text: string };

type Sel = { kind: "source" | "doc"; key: string } | null;

interface Layout {
  readonly bands: readonly {
    year: number | null;
    top: number;
    height: number;
    left: readonly Source[];
    right: readonly RightRow[];
  }[];
  readonly height: number;
  readonly y: ReadonlyMap<string, number>;
}

function buildBands(world: World): readonly (number | null)[] {
  const years = new Set<number>([2024, 2025, 2026, 2027]);
  for (const y of world.installedYears) years.add(y);
  for (const s of world.sessions) years.add(s.year);
  for (const src of world.sources) {
    if (src.savedYear !== null) years.add(src.savedYear);
  }
  const sorted = [...years].sort((a, b) => b - a);
  return [...sorted, null];
}

function layoutOf(world: World): Layout {
  const y = new Map<string, number>();
  let top = 0;
  const bandYears = buildBands(world);

  const bands = bandYears.map((year) => {
    const left = world.sources.filter((s) => s.savedYear === year);
    const sessions = world.sessions.filter((s) => s.year === year);
    const right: RightRow[] = sessions.flatMap((session): RightRow[] => [
      { kind: "session", key: `ses:${session.key}`, session },
      ...docsOf(world, session.key).map(
        (d): RightRow => ({ kind: "doc", key: `doc:${d.openId}`, openId: d.openId, session }),
      ),
    ]);
    if (year && world.installedYears.includes(year)) {
      right.push({ kind: "slip", key: `slip:${year}`, year });
    } else if (year) {
      right.push({
        kind: "note",
        key: `note:${year}`,
        text: `Revit ${year} is not installed on this machine`,
      });
    } else {
      right.push({
        kind: "note",
        key: "note:null",
        text: "saved year unread: plot a course to any Revit",
      });
    }

    left.forEach((s, i) => y.set(`src:${s.key}`, top + HEAD + i * ROW + ROW / 2));
    right.forEach((r, i) => y.set(r.key, top + HEAD + i * ROW + ROW / 2));
    const band = {
      year,
      top,
      height: HEAD + Math.max(left.length, right.length, 1) * ROW + 14,
      left,
      right,
    };
    top += band.height;
    return band;
  });

  return { bands, height: top, y };
}

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const dx = Math.max(40, (x2 - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
};

function sourceHazards(source: Source): string[] {
  const missing = source.links?.filter((l) => l.missing).length ?? 0;
  return [
    source.unsynced ? `${source.unsynced.changes} unsynced` : null,
    missing ? `${missing} links missing` : null,
    source.savedYear === null ? "year unread" : null,
  ].filter(Boolean) as string[];
}

/** Neon C Signal Chain inline wire adapters docked under the Admiralty Chart. */
function SignalChainStrip({
  plan,
  onFacet,
  onRun,
}: {
  plan: OpenPlan;
  onFacet: (key: FlagKey, value: string) => void;
  onRun: () => void;
}) {
  const byKey = (k: FlagKey) => plan.facets.find((f) => f.key === k)!;
  const adapters = (["upgrade", "unsynced", "links", "detach", "window", "addins", "wait"] as const)
    .map(byKey)
    .filter((f) => f.state === "ask" || f.state === "hazard" || f.state === "set");

  const snapInFacets = (["detach", "upgrade", "window", "links", "addins", "wait"] as const)
    .map(byKey)
    .filter((f) => f.state !== "na");

  const targetText = plan.already
    ? `Open in ${sessionLabel(plan.already.session)}`
    : plan.target.kind === "reuse"
      ? sessionLabel(plan.target.session)
      : plan.target.kind === "start"
        ? `New Revit ${plan.target.year}`
        : "No target";

  return (
    <div
      data-ground="recess"
      className="flex flex-wrap items-center gap-1.5 border-t border-line-2 px-2.5 py-2 font-mono text-small"
    >
      <span className="caps text-ink-2">Signal Chain</span>
      <Chip>{plan.source.title}</Chip>
      <span className="text-ink-mute">──</span>

      {adapters.length === 0 ? (
        <span className="text-ink-2">[DEFAULTS OK]</span>
      ) : (
        adapters.map((f) => {
          const toggleNext = () => {
            if (f.key === "upgrade") onFacet("upgrade", f.value === "upgrade" ? "no" : "upgrade");
            else if (f.key === "links") onFacet("links", f.value === "allow" ? "refuse" : "allow");
            else if (f.key === "unsynced")
              onFacet("unsynced", f.value === "keep" ? "discard" : "keep");
            else if (f.key === "detach")
              onFacet("detach", f.value === "detach" ? "attached" : "detach");
            else if (f.key === "window")
              onFacet("window", f.value === "headless" ? "windowed" : "headless");
            else if (f.key === "addins") onFacet("addins", f.value === "all" ? "private" : "all");
            else if (f.key === "wait") onFacet("wait", f.value === "no-wait" ? "120" : "no-wait");
          };
          const badgeVal =
            f.state === "ask" ? "ASK" : f.value ? f.value.toUpperCase() : f.word.toUpperCase();
          return (
            <button
              key={f.key}
              type="button"
              data-damage={f.state === "ask" ? "" : undefined}
              onClick={toggleNext}
              className="r2o-adapter"
              data-hint={`${f.label}: ${f.why} (click to cycle)`}
            >
              <span>{f.key.toUpperCase()}:</span> <strong>{badgeVal}</strong>
            </button>
          );
        })
      )}

      {snapInFacets.length > 0 && (
        <Popover>
          <PopoverTrigger data-control="quiet">+ adapter ▾</PopoverTrigger>
          <PopoverContent aria-label="Snap SDK flag adapter onto course" side="top" align="start">
            <div className="flex flex-col gap-2">
              <span className="caps text-small text-ink-2">Snap SDK Adapter onto Course</span>
              <div className="flex flex-wrap gap-1.5">
                {snapInFacets.map((f) => (
                  <FacetMenu key={f.key} f={f} onChoose={(v) => onFacet(f.key, v)}>
                    {f.label}: {f.value || "ask"}
                  </FacetMenu>
                ))}
              </div>
            </div>
          </PopoverContent>
        </Popover>
      )}

      <span className="text-ink-mute">──▶</span>
      <Chip tone={plan.refusals.length > 0 ? "alarm" : "done"}>{targetText}</Chip>

      <div className="ml-auto flex items-center gap-1.5">
        <Button
          kind="commit"
          label={plan.already ? "Focus open doc" : "Sail course"}
          refusal={!plan.already && !runnable(plan) ? (plan.refusals[0]?.says ?? "Blocked") : null}
          onPress={onRun}
        />
      </div>
    </div>
  );
}

/** Right Soundings Panel for the plotted course. */
function SoundingsPanel({
  plan,
  choose,
  onQuickFix,
  run,
}: {
  plan: OpenPlan;
  choose: (f: Facet, value: string) => void;
  onQuickFix: (fix: QuickFix) => void;
  run: () => void;
}) {
  const shown = plan.facets.filter((f) => f.state !== "na");
  const na = plan.facets.filter((f) => f.state === "na");

  return (
    <div className="r2o-stack">
      <div>
        <p className="m-0 text-title font-strong">{plan.source.title}</p>
        <p
          className="m-0 truncate font-mono text-small text-ink-2"
          data-hint={plan.source.selector}
        >
          {plan.source.selector}
        </p>
      </div>

      <div>
        <p className="caps m-0 mb-1 text-small text-ink-2">soundings</p>
        <ul className="r2o-soundings">
          {shown.map((f) => (
            <li key={f.key} data-r2o-state={f.state}>
              <span className="text-ink-2">{f.label}</span>
              <FacetMenu f={f} onChoose={(v) => choose(f, v)} />
              <span className="text-small text-ink-2">{f.why}</span>
            </li>
          ))}
        </ul>
        {na.length > 0 && (
          <p className="mt-2 mb-0 text-small text-ink-2">
            Off this chart: {na.map((f) => `${f.label.toLowerCase()} (${f.why})`).join("; ")}.
          </p>
        )}
      </div>

      {plan.refusals.map((r) => (
        <RefusalNote key={r.code} r={r} onQuickFix={onQuickFix} />
      ))}

      <div className="flex items-center gap-2">
        <Button
          kind="commit"
          label={
            plan.target.kind === "start"
              ? `Start Revit ${plan.target.year} and open`
              : "Open on this course"
          }
          refusal={plan.refusals[0]?.says ?? null}
          onPress={run}
        />
      </div>

      <Cli text={plan.cli} />
    </div>
  );
}

export function YearChartView({
  selectedSourceKey,
  onSelectSourceKey,
  askOfSource,
  onAsk,
  onDropAsk,
  onOpenCockpit,
}: {
  selectedSourceKey: string;
  onSelectSourceKey: (key: string) => void;
  askOfSource: (sourceKey: string) => OpenAsk;
  onAsk: (next: OpenAsk) => void;
  onDropAsk: (sourceKey: string) => void;
  onOpenCockpit: (sessionKey: string) => void;
}) {
  const desk = useDesk();
  const { world } = desk;

  // Seed default chart pick on Northgate HVAC (2024) in fixture mode so cross-latitude upgrade is immediately legible!
  const initialSel = useMemo<Sel>(() => {
    if (world.sources.some((s) => s.key === selectedSourceKey)) {
      return { kind: "source", key: selectedSourceKey };
    }
    if (world.sources.some((s) => s.key === "northgate-hvac")) {
      return { kind: "source", key: "northgate-hvac" };
    }
    if (world.sources[0]) return { kind: "source", key: world.sources[0].key };
    return null;
  }, [world.sources, selectedSourceKey]);

  const [sel, setSel] = useState<Sel>(initialSel);
  const field = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(960);

  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setWidth(Math.max(el.clientWidth, 860)));
    watch.observe(el);
    setWidth(Math.max(el.clientWidth, 860));
    return () => watch.disconnect();
  }, []);

  const layout = useMemo(() => layoutOf(world), [world]);
  const [x1, x2] = [PAD + LEFT, Math.max(PAD + LEFT + 120, width - PAD - RIGHT)];

  const activeSource =
    sel?.kind === "source"
      ? (world.sources.find((s) => s.key === sel.key) ?? world.sources[0])
      : undefined;
  const plan = activeSource ? planOpen(world, askOfSource(activeSource.key)) : null;
  const activeDoc = sel?.kind === "doc" ? world.docs.find((d) => d.openId === sel.key) : undefined;

  const courseTo = plan?.already
    ? `doc:${plan.already.doc.openId}`
    : plan?.target.kind === "reuse"
      ? `ses:${plan.target.session.key}`
      : plan?.target.kind === "start"
        ? `slip:${plan.target.year}`
        : null;

  const steer = (value: string) => {
    if (plan) onAsk(answer(plan.ask, "into", value));
  };

  const intoRefusal = (value: string) =>
    plan?.facets[0]?.choices.find((c) => c.value === value)?.refusal ?? null;

  const handleQuickFix = (fix: QuickFix) => {
    if (fix.kind === "cockpit" && fix.sessionKey) {
      onOpenCockpit(fix.sessionKey);
    } else if (plan && fix.kind === "facet" && fix.key && fix.value !== undefined) {
      onAsk(answer(plan.ask, fix.key, fix.value));
    }
  };

  const edges = world.docs.flatMap((d) => {
    const a = layout.y.get(`src:${d.source}`);
    const b = layout.y.get(`doc:${d.openId}`);
    return a === undefined || b === undefined
      ? []
      : [
          {
            key: d.openId,
            d: curve(x1, a, x2, b),
            kind: d.acquisition ? "copy" : "open",
            lit: sel?.key === d.openId || sel?.key === d.source,
          },
        ];
  });

  const courseFromY = plan ? layout.y.get(`src:${plan.source.key}`) : undefined;
  const courseToY = courseTo ? layout.y.get(courseTo) : undefined;
  const course =
    plan && courseFromY !== undefined && courseToY !== undefined && !plan.already
      ? { from: courseFromY, to: courseToY }
      : null;

  const buoys =
    plan && !plan.already
      ? plan.facets.filter((f) => f.key !== "into" && (f.state === "ask" || f.state === "set"))
      : [];

  if (world.mode === "live" && world.sources.length === 0 && world.sessions.length === 0) {
    return (
      <div className="grid flex-1 place-content-center justify-items-center gap-3 p-6">
        <Empty
          story="scope"
          exit="Start Revit on this machine, or switch to Fixture mode to explore the Year-Latitude Chart."
        >
          No live Revit sessions or documents to plot ({desk.census.readingState}).
        </Empty>
        <Button kind="commit" label="Switch to Fixture" onPress={() => desk.setMode("fixture")} />
      </div>
    );
  }

  return (
    <Split
      id="proto-r2-open-chart"
      axis="row"
      sized={{ side: "end", px: 420, max: 560 }}
      startSide={{ floor: 520 }}
      endSide={{ floor: 340 }}
      ground="recess"
      start={
        <Pane
          id="r2-open-chart-stage"
          title="Year-Latitude Chart · Crossing Upward = Upgrade"
          help="Left shore: files by saved Revit year. Right shore: running engines & slips. Click any engine to inspect in Cockpit, or steer the plotted course."
          scroll="clip"
          body="flush"
          actions={
            <span className="r2o-key text-small text-ink-2">
              <svg width="24" height="8" aria-hidden>
                <path d="M0 4 H24" className="r2o-edge" data-r2o-kind="open" />
              </svg>{" "}
              open
              <svg width="24" height="8" aria-hidden>
                <path d="M0 4 H24" className="r2o-edge" data-r2o-kind="copy" />
              </svg>{" "}
              Pea’s copy
              <svg width="24" height="8" aria-hidden>
                <path d="M0 4 H24" className="r2o-edge" data-r2o-kind="course" />
              </svg>{" "}
              course
            </span>
          }
        >
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 overflow-auto">
              <div ref={field} className="r2o-chart" style={{ height: layout.height }}>
                {layout.bands.map((b) => (
                  <div
                    key={String(b.year)}
                    className="r2o-band"
                    style={{ top: b.top, height: b.height }}
                  >
                    <span className="r2o-band-year text-head">{b.year ?? "?"}</span>
                    <span className="r2o-shore caps text-small text-ink-2" style={{ left: PAD }}>
                      {b.year ? `saved in ${b.year}` : "saved year unread"}
                    </span>
                    <span className="r2o-shore caps text-small text-ink-2" style={{ right: PAD }}>
                      {b.year ? `Revit ${b.year}` : ""}
                    </span>
                  </div>
                ))}

                <svg className="r2o-wires" width={width} height={layout.height} aria-hidden>
                  {edges.map((e) => (
                    <path
                      key={e.key}
                      d={e.d}
                      className="r2o-edge"
                      data-r2o-kind={e.kind}
                      data-r2o-lit={e.lit || undefined}
                    />
                  ))}
                  {course && (
                    <path
                      d={curve(x1, course.from, x2, course.to)}
                      className="r2o-edge"
                      data-r2o-kind="course"
                      data-r2o-bad={plan?.refusals.length ? "" : undefined}
                    />
                  )}
                </svg>

                {course && buoys.length > 0 && (
                  <div
                    className="r2o-buoys"
                    style={{ left: (x1 + x2) / 2, top: (course.from + course.to) / 2 }}
                  >
                    {buoys.map((f) => (
                      <span key={f.key} className="r2o-buoy text-small" data-r2o-state={f.state}>
                        {f.word}
                      </span>
                    ))}
                  </div>
                )}

                {/* Left Shore: Sources */}
                {layout.bands.flatMap((b) =>
                  b.left.map((s) => {
                    const marks = sourceHazards(s);
                    const open = world.docs.some((d) => d.source === s.key && !d.acquisition);
                    const yCenter = layout.y.get(`src:${s.key}`)!;
                    return (
                      <button
                        key={s.key}
                        type="button"
                        className="r2o-node"
                        aria-pressed={sel?.kind === "source" && sel.key === s.key}
                        style={{ left: PAD, width: LEFT, top: yCenter - ROW / 2 }}
                        onClick={() => {
                          setSel({ kind: "source", key: s.key });
                          onSelectSourceKey(s.key);
                        }}
                      >
                        <span className="r2o-origin font-mono text-small text-ink-2">
                          {s.origin === "template"
                            ? "tpl"
                            : s.origin === "cloud"
                              ? "cld"
                              : s.origin === "library"
                                ? "rfa"
                                : "dsk"}
                        </span>
                        <span
                          className={`min-w-0 flex-1 truncate text-left ${open ? "font-strong" : ""}`}
                        >
                          {s.title}
                          <span className="text-ink-2">.{s.ext}</span>
                        </span>
                        {marks.length > 0 && (
                          <span data-tone="caution" className="shrink-0 text-small">
                            {marks.join(" · ")}
                          </span>
                        )}
                        <span className="r2o-port" />
                      </button>
                    );
                  }),
                )}

                {/* Right Shore: Running Revits, Open Berths, and Empty Slips */}
                {layout.bands.flatMap((b) =>
                  b.right.map((r) => {
                    const yCenter = layout.y.get(r.key)!;
                    const place = { right: PAD, width: RIGHT, top: yCenter - ROW / 2 };
                    const target =
                      r.kind === "session"
                        ? r.session.key
                        : r.kind === "slip"
                          ? `start:${r.year}`
                          : "";
                    const here = courseTo === r.key;
                    const steerable =
                      plan && !plan.already && (r.kind === "session" || r.kind === "slip");

                    if (r.kind === "note") {
                      return (
                        <p key={r.key} className="r2o-node r2o-note m-0 text-ink-2" style={place}>
                          {r.text}
                        </p>
                      );
                    }

                    return (
                      <div
                        key={r.key}
                        className="r2o-node"
                        data-r2o-row={r.kind}
                        data-r2o-here={here || undefined}
                        data-damage={
                          r.kind === "session" && r.session.dialogs.length > 0 ? "" : undefined
                        }
                        style={place}
                      >
                        <span className="r2o-port" />
                        {r.kind === "session" ? (
                          <button
                            type="button"
                            className="r2o-node-main"
                            onClick={() => onOpenCockpit(r.session.key)}
                            data-hint="Open Engine & Holdings Cockpit"
                          >
                            <span className="truncate font-strong">{sessionLabel(r.session)}</span>
                            <span className="truncate text-small">
                              <Health s={r.session} compact />
                            </span>
                            {r.session.owner === "pea" && (
                              <span data-tone="pea" className="shrink-0 text-small">
                                Pea
                              </span>
                            )}
                            {r.session.custody !== "controlled" && (
                              <span
                                className={`shrink-0 text-small ${r.session.custody === "observed" ? "r2o-dashed text-ink-2" : ""}`}
                                data-tone={r.session.custody === "foreign" ? "caution" : undefined}
                              >
                                {r.session.custody}
                              </span>
                            )}
                          </button>
                        ) : r.kind === "doc" ? (
                          (() => {
                            const berthDoc = world.docs.find((d) => d.openId === r.openId);
                            return berthDoc ? (
                              <button
                                type="button"
                                className="r2o-node-main"
                                aria-pressed={sel?.kind === "doc" && sel.key === r.openId}
                                onClick={() => setSel({ kind: "doc", key: r.openId })}
                              >
                                <span className="min-w-0 flex-1 truncate text-left">
                                  {berthDoc.title}
                                </span>
                                <DocStateWord doc={berthDoc} />
                              </button>
                            ) : null;
                          })()
                        ) : (
                          <span className="r2o-node-main text-ink-2">
                            empty slip · Start Revit {r.year}
                          </span>
                        )}

                        {steerable &&
                          (here ? (
                            <span className="shrink-0 text-small font-strong">course</span>
                          ) : (
                            <Button
                              kind="quiet"
                              label="course"
                              refusal={intoRefusal(target)}
                              onPress={() => steer(target)}
                            />
                          ))}
                      </div>
                    );
                  }),
                )}
              </div>
            </div>

            {/* Bottom Modular Signal Chain Strip (Neon C fusion) */}
            {plan && (
              <SignalChainStrip
                plan={plan}
                onFacet={(k, v) => onAsk(answer(plan.ask, k, v))}
                onRun={() => {
                  desk.open(plan);
                  onDropAsk(plan.source.key);
                }}
              />
            )}
          </div>
        </Pane>
      }
      end={
        <Pane
          id="r2-open-soundings"
          title={
            plan
              ? plan.already
                ? "Open Place"
                : "Soundings"
              : activeDoc
                ? "Open Berth"
                : "Soundings"
          }
          help="Every applicable SDK flag for the plotted course, 1-click refusal quick-fixes, and CLI preview."
        >
          {plan?.already ? (
            <DocDetail doc={plan.already.doc} onOpenCockpit={onOpenCockpit} />
          ) : plan ? (
            <SoundingsPanel
              plan={plan}
              choose={(f, v) => onAsk(answer(plan.ask, f.key, v))}
              onQuickFix={handleQuickFix}
              run={() => {
                desk.open(plan);
                onDropAsk(plan.source.key);
              }}
            />
          ) : activeDoc ? (
            <DocDetail doc={activeDoc} onOpenCockpit={onOpenCockpit} />
          ) : (
            <Empty story="scope" exit="Pick a source file or berth on the chart.">
              Nothing plotted.
            </Empty>
          )}
        </Pane>
      }
    />
  );
}
