/**
 * Mode 3: Proof Sheet (Fable C + Neon C fusion).
 * - Left: Real `page-6.jpg` & `page-7.jpg` (plus LlamaParse text pages) with interactive
 *   LlamaParse (`block`) vs `refined` SVG/region bounding boxes + Neon C's Letter Reuse Guard
 *   (`A: p.6 Cabinet Depth ≠ p.7 Blower/Motor Clr Length`, etc.).
 * - Right top: Pea Extraction Audit Queue (`J/K` move, `Y` keep, `N` drop, `Flag Estimated`) +
 *   `Letters` per-table map tab + `Gaps` tab (`UNGROUNDED` MCA/MOCP).
 * - Right bottom: Fable C's `Trace` ("the family, lettered like the sheet") live orthographic face
 *   labeled with the submittal's exact letters right beside the PDF.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Menu, useCollection } from "@pe/ui/list";
import { Pane, Section, Split } from "@pe/ui/pane";
import { Button, Empty, Switcher, useKeys } from "@pe/ui/write";
import { CadDrawing } from "./cad-drawing";
import { ProvKey, ProvMark } from "./marks";
import { cellKey, isHcbSpec } from "./model";
import {
  KIND_LABEL,
  LETTER_REUSE_GUARD,
  PAGES,
  PAGE_IMAGE,
  PAGE_TITLE,
  SUBMITTAL,
  TABLES,
  blocksOf,
  letterConflicts,
  letterKey,
  letterRegions,
  type Region,
  type SheetTable,
} from "./provenance";
import { useStudio } from "./store";

type ProofPick =
  | { readonly kind: "letter"; readonly table: string; readonly letter: string }
  | { readonly kind: "param"; readonly param: string }
  | { readonly kind: "proposal"; readonly id: string }
  | null;

type ProofTab = "queue" | "letters" | "gaps";

interface SheetMark {
  readonly id: string;
  readonly region: Region;
  readonly label: string;
}

const pctStyle = (r: Region) => {
  const pageMeta = SUBMITTAL.pages.find((x) => x.page === r.page) ?? {
    width: 595.32,
    height: 841.92,
  };
  return {
    left: `${(r.x / pageMeta.width) * 100}%`,
    top: `${(r.y / pageMeta.height) * 100}%`,
    width: `${(r.w / pageMeta.width) * 100}%`,
    height: `${(r.h / pageMeta.height) * 100}%`,
  };
};

export function ProofSheetMode() {
  const s = useStudio();
  const hasHcbPdf = !s.isUsingLiveSpec && isHcbSpec(s.spec);

  const [page, setPage] = useState<number>(6);
  const [tab, setTab] = useState<ProofTab>("queue");
  const [zoom, setZoom] = useState<"fit" | "2x">("fit");
  const [pick, setPick] = useState<ProofPick>(null);
  const [reach, setReach] = useState<readonly Region[]>([]);
  const [hot, setHot] = useState<string | null>(null);
  const [jumpCount, setJumpCount] = useState(0);
  const [cursor, setCursor] = useState(0);

  // Honor external jump requests from Matrix or Bench provenance chips
  const lastJumpRef = useRef<number | null>(null);
  useEffect(() => {
    const j = s.proofJump;
    if (!j || j.nonce === lastJumpRef.current) return;
    lastJumpRef.current = j.nonce;
    if (j.page) setPage(j.page);
    if (j.tableId && j.letter) {
      setPick({ kind: "letter", table: j.tableId, letter: j.letter });
      setTab("letters");
    } else if (j.param) {
      setPick({ kind: "param", param: j.param });
    }
    setJumpCount((n) => n + 1);
  }, [s.proofJump]);

  const pending = useMemo(
    () => s.proposals.filter((p) => !s.verdicts[p.id]),
    [s.proposals, s.verdicts],
  );
  const pickedProposal =
    pick?.kind === "proposal" ? s.proposals.find((p) => p.id === pick.id) : undefined;
  const selParam =
    pick?.kind === "param"
      ? pick.param
      : pick?.kind === "letter"
        ? (s.letters[letterKey(pick.table, pick.letter)] ?? null)
        : (pickedProposal?.param ?? null);

  const spot = useMemo<readonly Region[]>(() => {
    if (!pick) return [];
    if (pick.kind === "letter") {
      const tbl = TABLES.find((t) => t.id === pick.table);
      return tbl ? letterRegions(tbl, pick.letter) : [];
    }
    const ev =
      pickedProposal?.evidence ?? (pick.kind === "param" ? s.evidence(pick.param) : undefined);
    return [ev?.region, ev?.callout].filter((r): r is Region => Boolean(r));
  }, [pick, pickedProposal, s]);

  const marks = useMemo<readonly SheetMark[]>(() => {
    const out: SheetMark[] = [];
    for (const t of TABLES.filter((x) => x.page === page)) {
      // Include LlamaParse block outline (`source: "block"`) so both block & refined boxes are interactive
      out.push({ id: `B|${t.id}`, region: t.region, label: `${t.title} (LlamaParse block)` });
      for (const l of t.letters) {
        letterRegions(t, l.letter).forEach((region, idx) =>
          out.push({
            id: `L|${t.id}|${l.letter}|${idx}`,
            region,
            label: `${l.letter}: ${l.means}`,
          }),
        );
      }
    }
    for (const param of Object.keys(s.spec.parameters)) {
      const ev = s.evidence(param);
      if (ev.region && ev.page === page && !ev.table) {
        out.push({ id: `P|${param}`, region: ev.region, label: param });
      }
    }
    return out;
  }, [page, s]);

  const goTo = (next: ProofPick, targetPage?: number) => {
    setPick(next);
    if (targetPage !== undefined && targetPage !== page) setPage(targetPage);
    setJumpCount((n) => n + 1);
  };

  const atProposal = pending[Math.min(cursor, Math.max(0, pending.length - 1))];
  const stepProposal = (delta: number) => {
    if (!pending.length) return;
    const idx = Math.max(0, Math.min(pending.length - 1, cursor + delta));
    setCursor(idx);
    const p = pending[idx];
    if (p) goTo({ kind: "proposal", id: p.id }, p.evidence.page);
  };

  useKeys(
    [
      { chord: "J", label: "Next proposal", run: () => stepProposal(1) },
      { chord: "K", label: "Previous proposal", run: () => stepProposal(-1) },
      {
        chord: "Y",
        label: "Keep proposal",
        run: () => atProposal && s.decideProposal(atProposal, "kept"),
      },
      {
        chord: "N",
        label: "Drop proposal",
        run: () => atProposal && s.decideProposal(atProposal, "dropped"),
      },
    ],
    undefined,
    { enabled: tab === "queue" && hasHcbPdf },
  );

  if (!hasHcbPdf) {
    return (
      <div className="flex min-h-0 flex-1 p-gutter">
        <Pane title="Proof Sheet">
          <div className="grid max-w-xl gap-3">
            <Empty
              story="scope"
              exit="Switch to MagicAire HCB (fixture) to inspect real submittal pages 6 & 7, or stay in Bench/Matrix for this family."
            >
              {s.isUsingLiveSpec
                ? `${s.spec.family.name} was captured from live Revit with no submittal PDF sidecar attached yet.`
                : "CAP Horizontal AHU carries its citations in parameter tooltips (3230 p.12 vs ESTIMATED); no rendered PDF pages are attached in this fixture."}
            </Empty>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                kind="commit"
                label="Open MagicAire HCB Proof Sheet"
                onPress={() => {
                  s.setSourceMode("fixture");
                  s.setFixtureId("hcb");
                }}
              />
              <Button kind="framed" label="Back to CAD Bench" onPress={() => s.setMode("bench")} />
              <Button kind="quiet" label="Open Matrix" onPress={() => s.setMode("matrix")} />
            </div>
          </div>
        </Pane>
      </div>
    );
  }

  const pageTables = TABLES.filter((t) => t.page === page);
  const conflicts = letterConflicts(s.letters);
  const gapCount = Object.keys(s.spec.parameters).filter((param) => {
    const ev = s.evidence(param);
    return ev.kind === "ungrounded" || ev.kind === "estimated" || ev.agrees === false;
  }).length;

  return (
    <div className="flex min-h-0 flex-1 p-gutter">
      <Split
        id="r2f-proof-split"
        axis="row"
        sized={{ side: "end", px: 540, max: 780 }}
        endSide={{ floor: 390 }}
        start={
          <Pane
            id="r2f-pdf-pane"
            title={`${SUBMITTAL.fileName} › p.${page} ${PAGE_TITLE[page] ?? ""}`}
            body="flush"
            scroll="clip"
            actions={
              <div className="flex items-center gap-2">
                <span className="text-small text-ink-2">
                  <span className="r2f-key-solid" /> block <span className="r2f-key-dashed" />{" "}
                  refined
                </span>
                <Switcher
                  label="PDF zoom"
                  value={zoom}
                  onChange={(v) => setZoom(v as "fit" | "2x")}
                  options={[
                    { value: "fit", label: "fit" },
                    { value: "2x", label: "2×" },
                  ]}
                />
              </div>
            }
          >
            {/* Neon C Letter Reuse Guard bar (always visible above PDF!) */}
            <div
              data-ground="artifact"
              className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-gutter py-1 text-small"
            >
              <span className="caps font-strong" data-tone="caution">
                Letter Reuse Guard
              </span>
              {LETTER_REUSE_GUARD.map((pair) => {
                const leftActive =
                  pick?.kind === "letter" &&
                  pick.table === pair.left.tableId &&
                  pick.letter === pair.letter;
                const rightActive =
                  pick?.kind === "letter" &&
                  pick.table === pair.right.tableId &&
                  pick.letter === pair.letter;
                return (
                  <span key={pair.letter} className="inline-flex items-center gap-1">
                    <span className="font-mono font-strong">{pair.letter}:</span>
                    <button
                      type="button"
                      aria-pressed={leftActive}
                      onClick={() => {
                        setTab("letters");
                        goTo(
                          { kind: "letter", table: pair.left.tableId, letter: pair.letter },
                          pair.left.page,
                        );
                      }}
                      className="r2f-pill-btn font-mono"
                    >
                      p.{pair.left.page} {pair.left.label}
                    </button>
                    <span className="text-ink-mute">≠</span>
                    <button
                      type="button"
                      aria-pressed={rightActive}
                      onClick={() => {
                        setTab("letters");
                        goTo(
                          { kind: "letter", table: pair.right.tableId, letter: pair.letter },
                          pair.right.page,
                        );
                      }}
                      className="r2f-pill-btn font-mono"
                    >
                      p.{pair.right.page} {pair.right.label}
                    </button>
                  </span>
                );
              })}
            </div>

            <div className="flex min-h-0 flex-1">
              <nav
                aria-label="Submittal pages"
                data-ground="recess"
                data-scroll
                className="r2f-pages flex w-44 shrink-0 flex-col overflow-y-auto"
              >
                {PAGES.map((n) => {
                  const count = pending.filter((p) => p.evidence.page === n).length;
                  return (
                    <button
                      key={n}
                      type="button"
                      aria-current={n === page ? "page" : undefined}
                      className="r2f-page-tab"
                      onClick={() => setPage(n)}
                    >
                      <span className="font-mono text-small">p.{n}</span>
                      <span className="min-w-0 flex-1 truncate text-start text-small">
                        {PAGE_TITLE[n]}
                      </span>
                      {count > 0 && (
                        <span data-tone="pea" className="font-mono text-small font-strong">
                          {count}
                        </span>
                      )}
                      {!PAGE_IMAGE[n] && <span className="text-small text-ink-mute">txt</span>}
                    </button>
                  );
                })}
              </nav>

              <div
                className="r2f-sheet-scroll min-w-0 flex-1 overflow-auto"
                data-scroll
                data-zoom={zoom}
              >
                <CutSheetCanvas
                  page={page}
                  marks={marks}
                  spot={spot}
                  reach={reach}
                  hot={hot}
                  jump={jumpCount}
                  onReach={setHot}
                  onPick={(id) => {
                    const [kind, a, b] = id.split("|");
                    if (kind === "L" && a && b) {
                      setPick({ kind: "letter", table: a, letter: b });
                      setTab("letters");
                    } else if (kind === "P" && a) {
                      setPick({ kind: "param", param: a });
                    }
                  }}
                />
              </div>
            </div>
          </Pane>
        }
        end={
          <Split
            id="r2f-proof-trace"
            axis="column"
            sized={{ side: "end", px: 255, max: 400 }}
            endSide={{ fold: "Trace", floor: 170 }}
            start={
              <Pane
                id="r2f-proof-audit"
                title="Read from the sheet"
                actions={
                  <Switcher
                    label="Proof sheet panel"
                    value={tab}
                    onChange={(v) => setTab(v as ProofTab)}
                    options={[
                      { value: "queue", label: `Queue (${pending.length})` },
                      { value: "letters", label: "Letters" },
                      { value: "gaps", label: `Gaps (${gapCount})` },
                    ]}
                  />
                }
              >
                {tab === "queue" && (
                  <div className="grid gap-gutter">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        kind="commit"
                        label="Keep all printed"
                        refusal={
                          pending.some((p) => p.evidence.kind === "cited")
                            ? null
                            : "No pending printed proposals"
                        }
                        onPress={() => {
                          for (const p of pending) {
                            if (p.evidence.kind === "cited") s.decideProposal(p, "kept");
                          }
                        }}
                      />
                      <span className="text-small text-ink-2">
                        <kbd>J</kbd>/<kbd>K</kbd> move · <kbd>Y</kbd> keep · <kbd>N</kbd> drop
                      </span>
                      <span className="ml-auto font-mono text-small" data-tone="pea">
                        {
                          Object.values(s.verdicts).filter((v) => v === "kept" || v === "estimated")
                            .length
                        }{" "}
                        staged
                      </span>
                    </div>

                    <ul className="grid">
                      {s.proposals.map((p) => {
                        const verdict = s.verdicts[p.id];
                        const isSelected = pick?.kind === "proposal" && pick.id === p.id;
                        return (
                          <li
                            key={p.id}
                            aria-selected={isSelected}
                            data-verdict={verdict}
                            className="r2f-proposal grid gap-x-2 border-b border-line px-1 py-1"
                            onPointerEnter={() =>
                              setReach(
                                [p.evidence.region, p.evidence.callout].filter((r): r is Region =>
                                  Boolean(r),
                                ),
                              )
                            }
                            onPointerLeave={() => setReach([])}
                          >
                            <button
                              type="button"
                              className="r2f-proposal-body cursor-pointer border-0 bg-transparent p-0 text-start"
                              onClick={() => {
                                setCursor(Math.max(0, pending.indexOf(p)));
                                goTo({ kind: "proposal", id: p.id }, p.evidence.page);
                              }}
                            >
                              <span className="font-mono text-small">{p.type}</span> ·{" "}
                              <span>{p.param}</span> ←{" "}
                              <span className="font-mono font-strong" data-tone="pea">
                                {p.value}
                              </span>
                              <span className="block text-small text-ink-2">{p.why}</span>
                            </button>
                            <span className="flex items-center gap-1">
                              <ProvMark e={p.evidence} />
                              {verdict ? (
                                <Button
                                  kind="quiet"
                                  label={`${verdict} · undo`}
                                  onPress={() => s.decideProposal(p, null)}
                                />
                              ) : (
                                <>
                                  <Button
                                    label="Keep"
                                    onPress={() => s.decideProposal(p, "kept")}
                                  />
                                  <Button
                                    kind="framed"
                                    label="Flag Est"
                                    onPress={() => s.decideProposal(p, "estimated")}
                                  />
                                  <Button
                                    kind="quiet"
                                    label="Drop"
                                    onPress={() => s.decideProposal(p, "dropped")}
                                  />
                                </>
                              )}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                {tab === "letters" &&
                  (pageTables.length ? (
                    <div className="grid gap-3">
                      {pageTables.map((tbl) => (
                        <LetterLedger
                          key={tbl.id}
                          table={tbl}
                          conflicts={conflicts}
                          picked={
                            pick?.kind === "letter" && pick.table === tbl.id ? pick.letter : null
                          }
                          onPick={(letter) => setPick({ kind: "letter", table: tbl.id, letter })}
                          onReach={(letter) => setReach(letter ? letterRegions(tbl, letter) : [])}
                        />
                      ))}
                    </div>
                  ) : (
                    <Empty story="scope" exit="Select page 5, 6, or 7 to inspect lettered tables.">
                      No lettered table on page {page}.
                    </Empty>
                  ))}

                {tab === "gaps" && (
                  <GapsTab
                    picked={selParam}
                    onPick={(param) => goTo({ kind: "param", param }, s.evidence(param).page)}
                  />
                )}
              </Pane>
            }
            end={
              <Pane
                id="r2f-trace-pane"
                title={`Trace · ${s.activeType}`}
                body="flush"
                scroll="clip"
                actions={
                  <span data-scroll className="flex max-w-80 items-center gap-1 overflow-x-auto">
                    {s.types.map((t) => (
                      <Button
                        key={t}
                        kind="quiet"
                        label={t.replace("HCB ", "")}
                        hint={t}
                        pressed={t === s.activeType}
                        onPress={() => s.setActiveType(t)}
                      />
                    ))}
                  </span>
                }
              >
                <CadDrawing
                  env={s.env()}
                  view="front"
                  selParam={selParam}
                  evidence={(p) => s.evidence(p)}
                  text={(p) => s.text(p)}
                  onParam={(param) => goTo({ kind: "param", param }, s.evidence(param).page)}
                  caption="the family, lettered like the sheet"
                />
              </Pane>
            }
          />
        }
      />
    </div>
  );
}

function CutSheetCanvas({
  page,
  marks,
  spot,
  reach,
  hot,
  jump,
  onPick,
  onReach,
}: {
  readonly page: number;
  readonly marks: readonly SheetMark[];
  readonly spot: readonly Region[];
  readonly reach: readonly Region[];
  readonly hot: string | null;
  readonly jump: number;
  readonly onPick: (id: string) => void;
  readonly onReach: (id: string | null) => void;
}) {
  const image = PAGE_IMAGE[page];
  const pageSpot = spot.filter((r) => r.page === page);
  const firstRef = useRef<HTMLSpanElement>(null);
  const pageMeta = SUBMITTAL.pages.find((p) => p.page === page) ?? {
    width: 595.32,
    height: 841.92,
  };

  useEffect(() => {
    if (jump) firstRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [jump]);

  if (!image) {
    return (
      <div className="grid gap-2 p-gutter">
        <p className="text-small text-ink-2">
          <span className="caps">p.{page} LlamaParse text</span> · no page render in this fixture
        </p>
        {blocksOf(page)
          .filter((b) => b.kind !== "footer")
          .map((b) => (
            <pre
              key={b.id}
              className="overflow-x-auto font-mono text-small whitespace-pre text-ink-2"
            >
              {b.md}
            </pre>
          ))}
      </div>
    );
  }

  return (
    <div className="r2f-sheet" data-spot={pageSpot.length ? "" : undefined}>
      <img
        src={image}
        alt={`Cut sheet page ${page}: ${PAGE_TITLE[page] ?? ""}`}
        draggable={false}
      />

      {/* SVG connector leader between callout & table cell when two regions are spotlit */}
      {pageSpot.length >= 2 && (
        <svg
          className="r2f-sheet-svg"
          viewBox={`0 0 ${pageMeta.width} ${pageMeta.height}`}
          aria-hidden="true"
        >
          <line
            x1={pageSpot[0]!.x + pageSpot[0]!.w / 2}
            y1={pageSpot[0]!.y + pageSpot[0]!.h / 2}
            x2={pageSpot[1]!.x + pageSpot[1]!.w / 2}
            y2={pageSpot[1]!.y + pageSpot[1]!.h / 2}
            stroke="var(--commit)"
            strokeWidth={1.4}
            strokeDasharray="4 3"
          />
        </svg>
      )}

      {marks.map((m) => (
        <button
          key={m.id}
          type="button"
          aria-label={m.label}
          data-source={m.region.source}
          data-hot={hot === m.id || undefined}
          className="r2f-region"
          style={pctStyle(m.region)}
          onClick={() => onPick(m.id)}
          onPointerEnter={() => onReach(m.id)}
          onPointerLeave={() => onReach(null)}
        />
      ))}
      {reach
        .filter((r) => r.page === page)
        .map((r, i) => (
          <span key={`reach-${i}`} className="r2f-reach" style={pctStyle(r)} />
        ))}
      {pageSpot.map((r, i) => (
        <span
          key={`spot-${r.x}-${r.y}-${i}`}
          ref={i === 0 ? firstRef : undefined}
          className="r2f-spot"
          data-source={r.source}
          style={pctStyle(r)}
        />
      ))}
    </div>
  );
}

function LetterLedger({
  table,
  conflicts,
  picked,
  onPick,
  onReach,
}: {
  readonly table: SheetTable;
  readonly conflicts: ReadonlyMap<string, string>;
  readonly picked: string | null;
  readonly onPick: (letter: string) => void;
  readonly onReach: (letter: string | null) => void;
}) {
  const s = useStudio();
  return (
    <Section label={table.title} aside={<span>{table.rows.map((r) => r.label).join(" · ")}</span>}>
      <div
        className="r2f-letters grid items-center"
        style={{
          gridTemplateColumns: `2rem minmax(7rem,1fr) minmax(8.5rem,1.2fr) repeat(${table.rows.length}, 4.2rem)`,
        }}
      >
        <span className="caps text-small text-ink-2">ltr</span>
        <span className="caps text-small text-ink-2">measures</span>
        <span className="caps text-small text-ink-2">fills</span>
        {table.rows.map((r) => (
          <span key={r.label} className="caps truncate text-end text-small text-ink-2">
            {r.label.replace("HCB", "")}
          </span>
        ))}
        {table.letters.map((l) => {
          const key = letterKey(table.id, l.letter);
          const param = s.letters[key] ?? null;
          const clash = conflicts.get(key);
          return (
            <div
              key={l.letter}
              role="row"
              aria-selected={picked === l.letter}
              className="r2f-letter-row col-span-full grid grid-cols-subgrid items-center border-b border-line"
              onPointerEnter={() => onReach(l.letter)}
              onPointerLeave={() => onReach(null)}
              onClick={() => onPick(l.letter)}
            >
              <span className="font-mono font-strong">{l.letter}</span>
              <span className="min-w-0">
                <span className="block truncate text-small">{l.means}</span>
                {clash && (
                  <span className="block truncate text-small" data-tone="caution">
                    ≠ {clash}
                  </span>
                )}
              </span>
              <LetterParamPicker tableId={table.id} letter={l.letter} param={param} />
              {table.rows.map((r) => {
                const sheet = r.cells[l.letter]!;
                const specs = r.types.map(
                  (type) =>
                    s.staged.get(cellKey(type, param ?? ""))?.value ??
                    s.spec.types[type]?.[param ?? ""],
                );
                const agree = param
                  ? specs.map((v) =>
                      v === undefined ? null : Math.abs(parseFloat(v) - parseFloat(sheet)) < 0.005,
                    )
                  : [];
                const off = agree.includes(false);
                const blank = agree.includes(null);
                return (
                  <span
                    key={r.label}
                    className="text-end font-mono text-small"
                    data-damage={off || undefined}
                  >
                    {sheet}
                    <span data-tone={off ? "alarm" : blank ? "pea" : "done"}>
                      {!param ? " ·" : off ? " ≠" : blank ? " +" : " ✓"}
                    </span>
                  </span>
                );
              })}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function LetterParamPicker({
  tableId,
  letter,
  param,
}: {
  readonly tableId: string;
  readonly letter: string;
  readonly param: string | null;
}) {
  const s = useStudio();
  const options = useMemo(
    () => [
      { key: "", item: "not modeled" },
      ...Object.entries(s.spec.parameters)
        .filter(
          ([, d]) => !d.formula && (d.dataType === "Length" || d.sharedSpecId?.includes(":length")),
        )
        .map(([name]) => ({ key: name, item: name })),
    ],
    [s.spec.parameters],
  );
  const menu = useCollection<string>({
    nodes: options,
    text: (x) => x,
    mode: "fuzzy",
    onPick: (key) => s.setLetter(letterKey(tableId, letter), key || null),
  });
  return (
    <Menu
      of={menu}
      label={`Parameter letter ${letter} maps to`}
      row={(x) => ({ title: x })}
      trigger={(t) => (
        <Button kind="quiet" label={param ?? "not modeled"} {...t}>
          <span className={param ? "truncate text-small" : "truncate text-small text-ink-mute"}>
            {param ?? "not modeled"}
          </span>{" "}
          ▾
        </Button>
      )}
    />
  );
}

function GapsTab({
  picked,
  onPick,
}: {
  readonly picked: string | null;
  readonly onPick: (param: string) => void;
}) {
  const s = useStudio();
  const rows = Object.keys(s.spec.parameters)
    .map((param) => ({ param, ev: s.evidence(param), value: s.text(param) }))
    .filter((r) => r.ev.kind === "ungrounded" || r.ev.kind === "estimated" || r.ev.agrees === false)
    .toSorted((a, b) => {
      const rank = (x: typeof a) =>
        x.ev.agrees === false ? 0 : x.ev.kind === "ungrounded" ? 1 : 2;
      return rank(a) - rank(b) || a.param.localeCompare(b.param);
    });

  return (
    <div className="grid gap-gutter">
      <p className="text-small text-ink-2">
        {s.activeType}: {rows.length} of {Object.keys(s.spec.parameters).length} parameters are
        ungrounded, estimated, or disagree with the submittal (MCA / MOCP / Voltage highlighted).
      </p>
      <ul className="grid">
        {rows.map((r) => (
          <li
            key={r.param}
            aria-selected={picked === r.param}
            data-damage={r.ev.kind === "ungrounded" || r.ev.agrees === false ? "" : undefined}
            className="border-b border-line"
          >
            <div className="r2f-gap grid w-full gap-x-2 px-1 py-1">
              <button
                type="button"
                className="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-start font-mono text-small font-strong"
                onClick={() => onPick(r.param)}
              >
                {r.param}
              </button>
              <span className="font-mono text-small">{r.value || "blank"}</span>
              <span className="flex items-center gap-1">
                <ProvMark e={r.ev} />
                <Button kind="quiet" label="Edit →" onPress={() => s.jumpToMatrix(r.param)} />
              </span>
              <span className="col-span-full text-small text-ink-2">
                {KIND_LABEL[r.ev.kind]}: {r.ev.basis}
              </span>
            </div>
          </li>
        ))}
      </ul>
      <ProvKey />
    </div>
  );
}
