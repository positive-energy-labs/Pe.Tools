/**
 * C · Chart (unified live topology; the bold one). The workstation drawn as a chart: files at rest
 * on the left shore, running Revits and their berths on the right, and a line for every document
 * that is open. Latitude is the Revit year, so a file and the Revit that can open it sit on the
 * same band, and an upgrade is a course that visibly crosses a latitude line upward. Picking a
 * file plots its course before anything runs; hazards ride the course as buoys.
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty } from "@pe/ui/write";
import {
  INSTALLED,
  answer,
  docsOf,
  planOpen,
  sessionLabel,
  type Facet,
  type OpenPlan,
  type Session,
  type Source,
  type World,
  type Year,
} from "./model.ts";
import {
  Cli,
  DocDetail,
  DocStateWord,
  FacetMenu,
  FixtureMark,
  Health,
  LastReceipt,
  RefusalNote,
  SessionDetail,
  StartRevit,
} from "./parts.tsx";
import { useAsks, useDesk } from "./store.tsx";

const ROW = 26;
const HEAD = 30;
const LEFT = 340;
const RIGHT = 400;
const PAD = 12;
const BANDS: readonly (Year | null)[] = [2027, 2026, 2025, 2024, null];

type RightRow =
  | { kind: "session"; key: string; session: Session }
  | { kind: "doc"; key: string; openId: string; session: Session }
  | { kind: "slip"; key: string; year: Year }
  | { kind: "note"; key: string; text: string };
type Sel = { kind: "source" | "doc" | "session"; key: string } | null;

interface Layout {
  readonly bands: readonly {
    year: Year | null;
    top: number;
    height: number;
    left: readonly Source[];
    right: readonly RightRow[];
  }[];
  readonly height: number;
  /** Row centre y by node key (`src:`, `ses:`, `doc:`, `slip:`). */
  readonly y: ReadonlyMap<string, number>;
}

function layoutOf(world: World): Layout {
  const y = new Map<string, number>();
  let top = 0;
  const bands = BANDS.map((year) => {
    const left = world.sources.filter((s) => s.savedYear === year);
    const sessions = world.sessions.filter((s) => s.year === year);
    const right: RightRow[] = sessions.flatMap((session): RightRow[] => [
      { kind: "session", key: `ses:${session.key}`, session },
      ...docsOf(world, session.key).map(
        (d): RightRow => ({ kind: "doc", key: `doc:${d.openId}`, openId: d.openId, session }),
      ),
    ]);
    if (year && INSTALLED.includes(year)) right.push({ kind: "slip", key: `slip:${year}`, year });
    else if (year)
      right.push({
        kind: "note",
        key: `note:${year}`,
        text: `Revit ${year} is not installed on this machine`,
      });
    else
      right.push({
        kind: "note",
        key: "note:null",
        text: "saved year unread: plot a course to any Revit",
      });
    left.forEach((s, i) => y.set(`src:${s.key}`, top + HEAD + i * ROW + ROW / 2));
    right.forEach((r, i) => y.set(r.key, top + HEAD + i * ROW + ROW / 2));
    const band = {
      year,
      top,
      height: HEAD + Math.max(left.length, right.length) * ROW + 14,
      left,
      right,
    };
    top += band.height;
    return band;
  });
  return { bands, height: top, y };
}

const curve = (x1: number, y1: number, x2: number, y2: number) => {
  const dx = (x2 - x1) * 0.45;
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
};

function hazards(source: Source) {
  const missing = source.links?.filter((l) => l.missing).length ?? 0;
  return [
    source.unsynced ? `${source.unsynced.changes} unsynced` : null,
    missing ? `${missing} links missing` : null,
    source.savedYear === null ? "year unread" : null,
  ].filter(Boolean) as string[];
}

/** The fixed home for a plotted course: its soundings, refusals and the one button that sails it. */
function Plot({
  plan,
  choose,
  run,
}: {
  plan: OpenPlan;
  choose: (f: Facet, value: string) => void;
  run: () => void;
}) {
  const shown = plan.facets.filter((f) => f.state !== "na");
  const na = plan.facets.filter((f) => f.state === "na");
  return (
    <div className="of-stack">
      <div>
        <p className="text-title font-strong">{plan.source.title}</p>
        <p className="truncate font-mono text-ink-2" data-hint={plan.source.selector}>
          {plan.source.selector}
        </p>
      </div>
      <div>
        <p className="caps text-ink-2">soundings</p>
        <ul className="of-soundings">
          {shown.map((f) => (
            <li key={f.key} data-of-state={f.state}>
              <span className="text-ink-2">{f.label}</span>
              <FacetMenu f={f} onChoose={(v) => choose(f, v)} />
              <span className="text-ink-2">{f.why}</span>
            </li>
          ))}
        </ul>
        {na.length > 0 && (
          <p className="text-ink-2">
            Off this chart: {na.map((f) => `${f.label.toLowerCase()} (${f.why})`).join("; ")}.
          </p>
        )}
      </div>
      {plan.refusals.map((r) => (
        <RefusalNote key={r.code} r={r} />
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

export function Chart() {
  const desk = useDesk();
  const { world } = desk;
  const asks = useAsks();
  const [sel, setSel] = useState<Sel>({ kind: "source", key: "northgate-hvac" });
  const field = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1000);
  useLayoutEffect(() => {
    const el = field.current!;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    setWidth(el.clientWidth);
    return () => watch.disconnect();
  }, []);
  const layout = useMemo(() => layoutOf(world), [world]);
  const [x1, x2] = [PAD + LEFT, width - PAD - RIGHT];

  const source = sel?.kind === "source" ? world.sources.find((s) => s.key === sel.key) : undefined;
  const plan = source ? planOpen(world, asks.of(source.key)) : null;
  const doc = sel?.kind === "doc" ? world.docs.find((d) => d.openId === sel.key) : undefined;
  const session =
    sel?.kind === "session" ? world.sessions.find((s) => s.key === sel.key) : undefined;
  const courseTo = plan?.already
    ? `doc:${plan.already.doc.openId}`
    : plan?.target.kind === "reuse"
      ? `ses:${plan.target.session.key}`
      : plan?.target.kind === "start"
        ? `slip:${plan.target.year}`
        : null;
  const steer = (value: string) => plan && asks.put(answer(plan.ask, "into", value));
  const intoRefusal = (value: string) =>
    plan?.facets[0]!.choices.find((c) => c.value === value)?.refusal ?? null;

  const edges = world.docs.flatMap((d) => {
    const [a, b] = [layout.y.get(`src:${d.source}`), layout.y.get(`doc:${d.openId}`)];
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
  const course =
    plan && courseTo && !plan.already
      ? { from: layout.y.get(`src:${plan.source.key}`)!, to: layout.y.get(courseTo)! }
      : null;
  const buoys =
    plan && !plan.already
      ? plan.facets.filter((f) => f.key !== "into" && (f.state === "ask" || f.state === "set"))
      : [];

  return (
    <>
      <header className="of-head">
        <span className="text-title font-strong">Chart</span>
        <FixtureMark />
        <span className="of-key text-ink-2">
          <svg width="28" height="8" aria-hidden>
            <path d="M0 4 H28" className="of-edge" data-of-kind="open" />
          </svg>{" "}
          open
          <svg width="28" height="8" aria-hidden>
            <path d="M0 4 H28" className="of-edge" data-of-kind="copy" />
          </svg>{" "}
          Pea’s copy
          <svg width="28" height="8" aria-hidden>
            <path d="M0 4 H28" className="of-edge" data-of-kind="course" />
          </svg>{" "}
          plotted course
          <span className="of-latitude-key" /> latitude = Revit year · crossing upward = upgrade
        </span>
        <span className="ml-auto">
          <StartRevit />
        </span>
      </header>
      <Split
        id="proto-open-fable-c"
        axis="row"
        sized={{ side: "end", px: 420 }}
        endSide={{ floor: 340 }}
        ground="recess"
        start={
          <Pane head={false} body="flush" title="Chart">
            <div ref={field} className="of-chart" style={{ height: layout.height }}>
              {layout.bands.map((b) => (
                <div
                  key={String(b.year)}
                  className="of-band"
                  style={{ top: b.top, height: b.height }}
                >
                  <span className="of-band-year text-head">{b.year ?? "?"}</span>
                  <span className="of-shore caps text-ink-2" style={{ left: PAD }}>
                    {b.year ? `saved in ${b.year}` : "saved year unread"}
                  </span>
                  <span className="of-shore caps text-ink-2" style={{ right: PAD }}>
                    {b.year ? `Revit ${b.year}` : ""}
                  </span>
                </div>
              ))}
              <svg className="of-wires" width={width} height={layout.height} aria-hidden>
                {edges.map((e) => (
                  <path
                    key={e.key}
                    d={e.d}
                    className="of-edge"
                    data-of-kind={e.kind}
                    data-of-lit={e.lit || undefined}
                  />
                ))}
                {course && (
                  <path
                    d={curve(x1, course.from, x2, course.to)}
                    className="of-edge"
                    data-of-kind="course"
                    data-of-bad={plan!.refusals.length ? "" : undefined}
                  />
                )}
              </svg>
              {course && buoys.length > 0 && (
                <div
                  className="of-buoys"
                  style={{ left: (x1 + x2) / 2, top: (course.from + course.to) / 2 }}
                >
                  {buoys.map((f) => (
                    <span key={f.key} className="of-buoy" data-of-state={f.state}>
                      {f.word}
                    </span>
                  ))}
                </div>
              )}
              {layout.bands.flatMap((b) =>
                b.left.map((s) => {
                  const marks = hazards(s);
                  const open = world.docs.some((d) => d.source === s.key && !d.acquisition);
                  return (
                    <button
                      key={s.key}
                      type="button"
                      className="of-node"
                      aria-pressed={sel?.kind === "source" && sel.key === s.key}
                      style={{
                        left: PAD,
                        width: LEFT,
                        top: layout.y.get(`src:${s.key}`)! - ROW / 2,
                      }}
                      onClick={() => setSel({ kind: "source", key: s.key })}
                    >
                      <span className="of-origin font-mono text-ink-2">
                        {s.origin === "template" ? "tpl" : s.origin === "cloud" ? "cld" : "dsk"}
                      </span>
                      <span
                        className={`min-w-0 flex-1 truncate text-left ${open ? "font-strong" : ""}`}
                      >
                        {s.title}
                        <span className="text-ink-2">.{s.ext}</span>
                      </span>
                      {marks.length > 0 && <span data-tone="caution">{marks.join(" · ")}</span>}
                      <span className="of-port" />
                    </button>
                  );
                }),
              )}
              {layout.bands.flatMap((b) =>
                b.right.map((r) => {
                  const top = layout.y.get(r.key)! - ROW / 2;
                  const place = { right: PAD, width: RIGHT, top };
                  const target =
                    r.kind === "session"
                      ? r.session.key
                      : r.kind === "slip"
                        ? `start:${r.year}`
                        : "";
                  const here = courseTo === r.key;
                  const steerable =
                    plan && !plan.already && (r.kind === "session" || r.kind === "slip");
                  if (r.kind === "note")
                    return (
                      <p key={r.key} className="of-node of-note text-ink-2" style={place}>
                        {r.text}
                      </p>
                    );
                  return (
                    <div
                      key={r.key}
                      className="of-node"
                      data-of-row={r.kind}
                      data-of-here={here || undefined}
                      data-damage={
                        r.kind === "session" && r.session.dialogs.length ? "" : undefined
                      }
                      style={place}
                    >
                      <span className="of-port" />
                      {r.kind === "session" ? (
                        <button
                          type="button"
                          className="of-node-main"
                          aria-pressed={sel?.kind === "session" && sel.key === r.session.key}
                          onClick={() => setSel({ kind: "session", key: r.session.key })}
                        >
                          <span className="truncate font-strong">{sessionLabel(r.session)}</span>
                          <span className="truncate">
                            <Health s={{ ...r.session, op: null }} />
                          </span>
                          {r.session.owner === "pea" && <span data-tone="pea">Pea’s</span>}
                          {r.session.custody !== "controlled" && (
                            <span
                              className={
                                r.session.custody === "observed" ? "of-dashed text-ink-2" : ""
                              }
                              data-tone={r.session.custody === "foreign" ? "caution" : undefined}
                            >
                              {r.session.custody}
                            </span>
                          )}
                        </button>
                      ) : r.kind === "doc" ? (
                        <button
                          type="button"
                          className="of-node-main of-node-doc"
                          aria-pressed={sel?.kind === "doc" && sel.key === r.openId}
                          onClick={() => setSel({ kind: "doc", key: r.openId })}
                        >
                          <span className="min-w-0 flex-1 truncate text-left">
                            {world.docs.find((d) => d.openId === r.openId)!.title}
                          </span>
                          <DocStateWord doc={world.docs.find((d) => d.openId === r.openId)!} />
                        </button>
                      ) : (
                        <span className="of-node-main text-ink-2">
                          empty slip · no Revit {r.year} running here
                        </span>
                      )}
                      {steerable &&
                        (here ? (
                          <span className="font-strong">course</span>
                        ) : (
                          <Button
                            kind="quiet"
                            label="course here"
                            refusal={intoRefusal(target)}
                            onPress={() => steer(target)}
                          />
                        ))}
                    </div>
                  );
                }),
              )}
            </div>
          </Pane>
        }
        end={
          <Pane
            title={
              plan
                ? plan.already
                  ? "Already open"
                  : "Plotted course"
                : doc
                  ? "Berth"
                  : session
                    ? "Revit"
                    : "Nothing picked"
            }
          >
            {plan?.already ? (
              <DocDetail doc={plan.already.doc} />
            ) : plan ? (
              <Plot
                plan={plan}
                choose={(f, v) => asks.put(answer(plan.ask, f.key, v))}
                run={() => (desk.open(plan), asks.drop(plan.source.key))}
              />
            ) : doc ? (
              <DocDetail doc={doc} />
            ) : session ? (
              <SessionDetail s={session} onDoc={(openId) => setSel({ kind: "doc", key: openId })} />
            ) : (
              <Empty story="scope" exit="Pick a file, a berth or a Revit on the chart.">
                Nothing picked.
              </Empty>
            )}
          </Pane>
        }
      />
      <LastReceipt />
    </>
  );
}
