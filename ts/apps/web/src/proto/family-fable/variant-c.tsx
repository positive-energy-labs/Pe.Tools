/**
 * C · Proof sheet (the bold one). The manufacturer's page is the workspace and the family is read
 * off it: a letter ledger per table (what does `J` mean HERE, and which parameter does it fill),
 * Pea's proposals as a review queue that stands on page regions, the list of values with no page
 * behind them, and a trace of the family drawn with the sheet's own letters to compare by eye.
 *
 * On trial: is "start from the evidence" the right front door for building a family from a PDF?
 * Real: both page renders, LlamaParse block boxes, every table value. Stand-ins: cell and callout
 * boxes (dashed outline; LlamaParse gives block boxes only) and the letter reading itself.
 */
import { useMemo, useState } from "react";
import { Menu, useCollection } from "@pe/ui/list";
import { Pane, Section, Split, Surface } from "@pe/ui/pane";
import { Button, Chip, Empty, Switcher, useKeys } from "@pe/ui/write";
import { useQuery } from "./nav";
import { CutSheet, Drawing, KIND_WORD, ProvKey, ProvMark, type SheetMark } from "./parts";
import {
  PAGES,
  PAGE_IMAGE,
  PAGE_TITLE,
  SUBMITTAL,
  TABLES,
  cellRegion,
  letterConflicts,
  letterKey,
  type Region,
  type SheetTable,
} from "./provenance";
import { useFoundry } from "./store";

type Pick =
  | { readonly kind: "letter"; readonly table: string; readonly letter: string }
  | { readonly kind: "param"; readonly param: string }
  | { readonly kind: "proposal"; readonly id: string }
  | null;
type Tab = "letters" | "queue" | "gaps";

const letterRegions = (t: SheetTable, letter: string): Region[] => {
  const l = t.letters.find((x) => x.letter === letter)!;
  return [
    l.callout,
    ...t.rows.map((r) => (l.column && r.band ? cellRegion(t, r, l) : undefined)),
  ].filter((r) => !!r);
};

export function VariantProof() {
  const f = useFoundry();
  const [pageText, setPageText] = useQuery("page", "6");
  const page = Number(pageText);
  const [tab, setTab] = useQuery("tab", "queue");
  const [zoom, setZoom] = useState<"fit" | "2x">("fit");
  const [pick, setPick] = useState<Pick>(null);
  const [reach, setReach] = useState<readonly Region[]>([]);
  const [hot, setHot] = useState<string | null>(null);
  const [jump, setJump] = useState(0);
  const hcb = f.specId === "hcb";

  const pending = f.proposals.filter((p) => !f.decided[p.id]);
  const picked = pick?.kind === "proposal" ? f.proposals.find((p) => p.id === pick.id) : undefined;
  const selParam =
    pick?.kind === "param"
      ? pick.param
      : pick?.kind === "letter"
        ? f.letters[letterKey(pick.table, pick.letter)]
        : (picked?.param ?? null);
  const spot: Region[] = useMemo(() => {
    if (!pick) return [];
    if (pick.kind === "letter")
      return letterRegions(TABLES.find((t) => t.id === pick.table)!, pick.letter);
    const e = picked?.evidence ?? (pick.kind === "param" ? f.evidence(pick.param) : undefined);
    return [e?.region, e?.callout].filter((r) => !!r);
  }, [pick, picked, f]);

  const marks: SheetMark[] = useMemo(() => {
    const out: SheetMark[] = [];
    for (const t of TABLES.filter((x) => x.page === page))
      for (const l of t.letters)
        letterRegions(t, l.letter).forEach((region, i) =>
          out.push({ id: `L|${t.id}|${l.letter}|${i}`, region, label: `${l.letter}: ${l.means}` }),
        );
    for (const param of Object.keys(f.spec.parameters)) {
      const e = f.evidence(param);
      if (e.region && e.page === page && !e.table)
        out.push({ id: `P|${param}`, region: e.region, label: param });
    }
    return out;
  }, [page, f]);
  const onMark = (id: string) => {
    const [kind, a, b] = id.split("|");
    if (kind === "L") {
      setPick({ kind: "letter", table: a!, letter: b! });
      setTab("letters", "replace");
    } else setPick({ kind: "param", param: a! });
  };
  /** A named move: go to the page a thing stands on and bring its region into view. */
  const goTo = (next: Pick, e?: { page?: number }) => {
    setPick(next);
    if (e?.page !== undefined && e.page !== page) setPageText(String(e.page));
    setJump((n) => n + 1);
  };

  const [cursor, setCursor] = useState(0);
  const at = pending[Math.min(cursor, pending.length - 1)];
  const step = (d: number) => {
    const i = Math.max(0, Math.min(pending.length - 1, cursor + d));
    setCursor(i);
    const p = pending[i];
    if (p) goTo({ kind: "proposal", id: p.id }, p.evidence);
  };
  useKeys(
    [
      { chord: "J", label: "Next proposal", run: () => step(1) },
      { chord: "K", label: "Previous proposal", run: () => step(-1) },
      { chord: "Y", label: "Keep this proposal", run: () => at && f.decide(at, "kept") },
      { chord: "N", label: "Drop this proposal", run: () => at && f.decide(at, "dropped") },
    ],
    undefined,
    { enabled: tab === "queue" && hcb },
  );

  if (!hcb)
    return (
      <Surface>
        <div className="flex min-h-0 flex-1 p-gutter">
          <Pane title="Proof sheet">
            <Empty story="scope" exit="switch back to the Magic Aire HCB family">
              The Commercial Aire spec has no cut sheet attached in this fixture; its sources are
              notes in its tooltips.
            </Empty>
            <Button label="Open Magic Aire HCB" onPress={() => f.setSpecId("hcb")} />
          </Pane>
        </div>
      </Surface>
    );

  const tables = TABLES.filter((t) => t.page === page);
  const conflicts = letterConflicts(f.letters);
  return (
    <Surface>
      <div className="flex min-h-0 flex-1 p-gutter">
        <Split
          id="pf-proof"
          axis="row"
          sized={{ side: "end", px: 520, max: 760 }}
          endSide={{ floor: 380 }}
          start={
            <Pane
              title={`${SUBMITTAL.fileName} › p.${page} ${PAGE_TITLE[page] ?? ""}`}
              body="flush"
              scroll="clip"
              actions={
                <>
                  <span className="text-ink-2">
                    <span className="pf-key-solid" /> LlamaParse box{" "}
                    <span className="pf-key-dashed" /> refined box
                  </span>
                  <Switcher
                    label="Zoom"
                    value={zoom}
                    onChange={setZoom}
                    options={[
                      { value: "fit", label: "fit" },
                      { value: "2x", label: "2×" },
                    ]}
                  />
                </>
              }
            >
              <div className="flex min-h-0 flex-1">
                <nav
                  aria-label="Pages"
                  data-ground="recess"
                  className="pf-pages flex w-44 shrink-0 flex-col overflow-y-auto"
                  data-scroll
                >
                  {PAGES.map((n) => {
                    const count = pending.filter((p) => p.evidence.page === n).length;
                    return (
                      <button
                        key={n}
                        type="button"
                        aria-current={n === page ? "page" : undefined}
                        className="pf-page-tab"
                        onClick={() => setPageText(String(n))}
                      >
                        <span className="font-mono">p.{n}</span>
                        <span className="min-w-0 flex-1 truncate text-start">{PAGE_TITLE[n]}</span>
                        {count > 0 && (
                          <span data-tone="pea" className="font-mono">
                            {count}
                          </span>
                        )}
                        {!PAGE_IMAGE[n] && <span className="text-ink-mute">text</span>}
                      </button>
                    );
                  })}
                </nav>
                <div
                  className="pf-sheet-scroll min-w-0 flex-1 overflow-auto"
                  data-scroll
                  data-zoom={zoom}
                >
                  <CutSheet
                    page={page}
                    marks={marks}
                    spot={spot}
                    reach={reach}
                    hot={hot}
                    onPick={onMark}
                    onReach={setHot}
                    jump={jump}
                  />
                </div>
              </div>
            </Pane>
          }
          end={
            <Split
              id="pf-proof-trace"
              axis="column"
              sized={{ side: "end", px: 250, max: 420 }}
              endSide={{ fold: "Trace", floor: 160 }}
              start={
                <Pane
                  title="Read from the sheet"
                  actions={
                    <Switcher
                      label="Read from the sheet"
                      value={tab as Tab}
                      onChange={(v) => setTab(v)}
                      options={[
                        {
                          value: "queue",
                          label: `queue ${pending.length}`,
                          hint: "values Pea would stage, each standing on a page region",
                        },
                        {
                          value: "letters",
                          label: "letters",
                          hint: "what each table letter means on this page",
                        },
                        { value: "gaps", label: "gaps", hint: "values with no page behind them" },
                      ]}
                    />
                  }
                >
                  {tab === "letters" &&
                    (tables.length ? (
                      tables.map((t) => (
                        <LetterLedger
                          key={t.id}
                          table={t}
                          conflicts={conflicts}
                          picked={
                            pick?.kind === "letter" && pick.table === t.id ? pick.letter : null
                          }
                          onPick={(letter) => setPick({ kind: "letter", table: t.id, letter })}
                          onReach={(letter) => setReach(letter ? letterRegions(t, letter) : [])}
                        />
                      ))
                    ) : (
                      <Empty story="scope" exit="open p.5, p.6 or p.7">
                        No lettered table on this page.
                      </Empty>
                    ))}
                  {tab === "queue" && (
                    <div className="grid gap-gutter">
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          label="Keep all printed"
                          hint="keep every proposal whose value is printed on a page"
                          refusal={
                            pending.some((p) => p.evidence.kind === "cited") ? null : "none pending"
                          }
                          onPress={() =>
                            pending
                              .filter((p) => p.evidence.kind === "cited")
                              .forEach((p) => f.decide(p, "kept"))
                          }
                        />
                        <span className="text-ink-2">
                          <kbd>J</kbd> <kbd>K</kbd> move · <kbd>Y</kbd> keep · <kbd>N</kbd> drop
                        </span>
                        <span className="ml-auto" data-tone="pea">
                          {Object.values(f.decided).filter((v) => v === "kept").length} kept, staged
                          by pea
                        </span>
                      </div>
                      <ul className="grid">
                        {f.proposals.map((p) => {
                          const verdict = f.decided[p.id];
                          const here = pick?.kind === "proposal" && pick.id === p.id;
                          return (
                            <li
                              key={p.id}
                              aria-selected={here}
                              className="pf-proposal grid gap-x-2 border-b border-line px-1 py-1"
                              data-verdict={verdict}
                              onPointerEnter={() =>
                                setReach([p.evidence.region, p.evidence.callout].filter((r) => !!r))
                              }
                              onPointerLeave={() => setReach([])}
                            >
                              <button
                                type="button"
                                className="pf-proposal-body text-start"
                                onClick={() => (
                                  setCursor(Math.max(0, pending.indexOf(p))),
                                  goTo({ kind: "proposal", id: p.id }, p.evidence)
                                )}
                              >
                                <span className="font-mono">{p.type}</span> · {p.param} ←{" "}
                                <span className="font-mono font-strong" data-tone="pea">
                                  {p.value}
                                </span>
                                <span className="block text-ink-2">{p.why}</span>
                              </button>
                              <span className="flex items-center gap-1">
                                <ProvMark e={p.evidence} />
                                {verdict ? (
                                  <Button
                                    kind="quiet"
                                    label={verdict === "kept" ? "kept · undo" : "dropped · undo"}
                                    onPress={() => f.decide(p, null)}
                                  />
                                ) : (
                                  <>
                                    <Button label="Keep" onPress={() => f.decide(p, "kept")} />
                                    <Button
                                      kind="quiet"
                                      label="Drop"
                                      onPress={() => f.decide(p, "dropped")}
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
                  {tab === "gaps" && (
                    <Gaps
                      onPick={(param) => goTo({ kind: "param", param }, f.evidence(param))}
                      picked={selParam ?? null}
                    />
                  )}
                </Pane>
              }
              end={
                <Pane
                  title={`Trace · ${f.type}`}
                  body="flush"
                  scroll="clip"
                  actions={
                    <span data-scroll className="flex max-w-80 items-center gap-1 overflow-x-auto">
                      {f.types.map((t) => (
                        <Button
                          key={t}
                          kind="quiet"
                          label={t.replace("HCB ", "")}
                          hint={t}
                          pressed={t === f.type}
                          onPress={() => f.setType(t)}
                        />
                      ))}
                    </span>
                  }
                >
                  <Drawing
                    env={f.env()}
                    view="front"
                    selParam={selParam}
                    evidence={(p) => f.evidence(p)}
                    text={(p) => f.text(p)}
                    onParam={(param) => goTo({ kind: "param", param }, f.evidence(param))}
                    caption="the family, lettered like the sheet"
                  />
                </Pane>
              }
            />
          }
        />
      </div>
    </Surface>
  );
}

/** One table's letters: what each means here, the parameter it fills, and whether the spec agrees. */
function LetterLedger(p: {
  table: SheetTable;
  conflicts: ReadonlyMap<string, string>;
  picked: string | null;
  onPick: (letter: string) => void;
  onReach: (letter: string | null) => void;
}) {
  const f = useFoundry();
  const { table: t } = p;
  return (
    <Section label={t.title} aside={<span>{t.rows.map((r) => r.label).join(" · ")}</span>}>
      <div
        className="pf-letters grid items-center"
        style={{
          gridTemplateColumns: `2rem minmax(7rem,1fr) minmax(9rem,1.2fr) repeat(${t.rows.length}, 4.5rem)`,
        }}
      >
        <span className="caps text-ink-2">ltr</span>
        <span className="caps text-ink-2">measures</span>
        <span className="caps text-ink-2">fills</span>
        {t.rows.map((r) => (
          <span key={r.label} className="caps truncate text-end text-ink-2">
            {r.label.replace("HCB", "")}
          </span>
        ))}
        {t.letters.map((l) => {
          const key = letterKey(t.id, l.letter);
          const param = f.letters[key] ?? null;
          const clash = p.conflicts.get(key);
          return (
            <div
              key={l.letter}
              role="row"
              aria-selected={p.picked === l.letter}
              className="pf-letter-row col-span-full grid grid-cols-subgrid items-center border-b border-line"
              onPointerEnter={() => p.onReach(l.letter)}
              onPointerLeave={() => p.onReach(null)}
              onClick={() => p.onPick(l.letter)}
            >
              <span className="font-mono font-strong">{l.letter}</span>
              <span className="min-w-0">
                <span className="block truncate">{l.means}</span>
                {clash && (
                  <span className="block truncate" data-tone="caution">
                    ≠ {clash}
                  </span>
                )}
              </span>
              <LetterPick tableId={t.id} letter={l.letter} param={param} />
              {t.rows.map((r) => {
                const sheet = r.cells[l.letter]!;
                const specs = r.types.map(
                  (type) =>
                    f.spec.types[type]?.[param ?? ""] ??
                    f.staged.get(`${type}\u0000${param}`)?.value,
                );
                const agree = param
                  ? specs.map((s) =>
                      s === undefined ? null : Math.abs(parseFloat(s) - parseFloat(sheet)) < 0.005,
                    )
                  : [];
                const off = agree.includes(false);
                const blank = agree.includes(null);
                return (
                  <span
                    key={r.label}
                    className="text-end font-mono"
                    data-damage={off || undefined}
                    data-hint={
                      off
                        ? `spec holds ${specs.filter(Boolean).join(" / ")}`
                        : blank
                          ? "blank on a type: see the queue"
                          : undefined
                    }
                  >
                    {sheet}
                    <span className="pf-check" data-tone={off ? "alarm" : blank ? "pea" : "done"}>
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

function LetterPick({
  tableId,
  letter,
  param,
}: {
  tableId: string;
  letter: string;
  param: string | null;
}) {
  const f = useFoundry();
  const options = useMemo(
    () => [
      { key: "", item: "not modeled" },
      ...Object.entries(f.spec.parameters)
        .filter(
          ([, d]) => !d.formula && (d.dataType === "Length" || d.sharedSpecId?.includes(":length")),
        )
        .map(([name]) => ({ key: name, item: name })),
    ],
    [f.spec],
  );
  const menu = useCollection<string>({
    nodes: options,
    text: (x) => x,
    mode: "fuzzy",
    onPick: (key) => f.setLetter(letterKey(tableId, letter), key || null),
  });
  return (
    <Menu
      of={menu}
      label={`Parameter ${letter} fills`}
      row={(x) => ({ title: x })}
      trigger={(t) => (
        <Button kind="quiet" label={param ?? "not modeled"} {...t}>
          <span className={param ? "truncate" : "truncate text-ink-mute"}>
            {param ?? "not modeled"}
          </span>{" "}
          ▾
        </Button>
      )}
    />
  );
}

/** Values on the active type with no page behind them, worst first. */
function Gaps({ onPick, picked }: { onPick: (param: string) => void; picked: string | null }) {
  const f = useFoundry();
  const rows = Object.keys(f.spec.parameters)
    .map((param) => ({ param, e: f.evidence(param), value: f.text(param) }))
    .filter(
      (r) =>
        r.value &&
        (r.e.kind === "estimated" ||
          r.e.kind === "ungrounded" ||
          r.e.agrees === false ||
          (r.e.kind === "cited" && r.e.agrees === null)),
    );
  const order = (r: (typeof rows)[number]) =>
    r.e.agrees === false ? 0 : r.e.kind === "ungrounded" ? 1 : r.e.kind === "estimated" ? 2 : 3;
  return (
    <div className="grid gap-gutter">
      <p className="text-ink-2">
        {f.type}: {rows.length} of {Object.keys(f.spec.parameters).length} values are not checked
        against a rendered page.
      </p>
      <ul className="grid">
        {rows
          .toSorted((a, b) => order(a) - order(b))
          .map((r) => (
            <li key={r.param} aria-selected={picked === r.param} className="border-b border-line">
              <button
                type="button"
                className="pf-gap grid w-full gap-x-2 px-1 py-1 text-start"
                onClick={() => onPick(r.param)}
              >
                <span className="min-w-0 truncate">{r.param}</span>
                <span className="font-mono">{r.value}</span>
                <ProvMark e={r.e} />
                <span className="col-span-full text-ink-2">
                  {r.e.kind === "cited"
                    ? "printed, not machine-checked: "
                    : `${KIND_WORD[r.e.kind]}: `}
                  {r.e.basis}
                </span>
              </button>
            </li>
          ))}
      </ul>
      <ProvKey />
      <Chip
        dashed
        hint="the letter reading and cell boxes are authored for this round; agreement marks are computed from the table values"
      >
        fixture reading
      </Chip>
    </div>
  );
}
