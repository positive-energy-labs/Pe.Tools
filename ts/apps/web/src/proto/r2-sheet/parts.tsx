/**
 * Shared instrument parts for `/proto-r2-sheet`:
 * - Zoomed PDF crop + full clickable page (`PdfPage`)
 * - Evidence & Review Drawer body (`EvidenceReviewPanel`) with `A` accept / `X` drop + persistent
 *   target-owned provenance markers that outlive commit
 * - Inline Combined Parameter editor (`CombinedBarEditor`) & grouped `<varies>` inspector
 * - Muse's void-cell → `/proto-r2-standards?adopt=<paramName>` handoff link (`VoidHandoffLink`)
 * - Armed `CommitButton`
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { List, useCollection, type Node } from "@pe/ui/list";
import { Popover, PopoverContent, PopoverTrigger } from "@pe/ui/tactile";
import { Button, Chip, Input, ValueDiff, useKeys } from "@pe/ui/write";
import { PDFS, type PdfDoc } from "./fixtures/project.ts";
import {
  VARIES,
  accept,
  commit,
  commitPlan,
  labelOf,
  missingFamilyCountOf,
  peaReads,
  readOf,
  reread,
  rowsOf,
  stage,
  subjectOf,
  undo,
  unstage,
  useWork,
  type CellRead,
  type State,
  type TargetEvidence,
  type TargetKey,
} from "./model.ts";
import { headerOf } from "./spec.ts";

/* ------------------------------------------------------------------ changes */

export interface ChangeItem {
  readonly key: TargetKey;
  readonly kind: "pea" | "human" | "drift" | "committed-evidence";
  readonly name: string;
  readonly label: string;
  readonly home: "instance" | "type";
  readonly from: string;
  readonly to: string;
  readonly open: boolean;
  readonly doc: PdfDoc | null;
  readonly item: string | null;
  readonly printed: string | null;
  readonly confidence: number | null;
  readonly drift: string | null;
  readonly elements: number;
  readonly evidenceStatus: TargetEvidence["status"] | null;
}

export function changesOf(s: State): readonly ChangeItem[] {
  const keys = new Set<TargetKey>([...s.staged.keys(), ...s.drift.keys()]);
  const pending = [...keys].map((key): ChangeItem => {
    const st = s.staged.get(key);
    const ev = s.evidence.get(key) ?? null;
    const subject = subjectOf(key);
    const docId = st?.source?.doc ?? ev?.doc ?? null;
    return {
      key,
      kind: st ? st.by : "drift",
      name: subject.name,
      label: labelOf(s, subject.param),
      home: subject.home,
      from: readOf(s, key),
      to: st?.value ?? s.drift.get(key) ?? "",
      open: st?.open ?? false,
      doc: docId ? (PDFS.find((d) => d.id === docId) ?? null) : null,
      item: st?.source?.item ?? ev?.item ?? null,
      printed: ev?.printed ?? null,
      confidence: st?.source?.confidence ?? ev?.confidence ?? null,
      drift: s.drift.get(key) ?? null,
      elements: subject.elements.length,
      evidenceStatus: ev?.status ?? null,
    };
  });
  // Committed target-owned evidence that survived write stays inspectable below active Work.
  const committedEvidence: ChangeItem[] = [];
  for (const [key, ev] of s.evidence.entries()) {
    if (ev.status !== "committed" || keys.has(key)) continue;
    const subject = subjectOf(key);
    committedEvidence.push({
      key,
      kind: "committed-evidence",
      name: subject.name,
      label: labelOf(s, subject.param),
      home: subject.home,
      from: readOf(s, key),
      to: ev.value,
      open: false,
      doc: PDFS.find((d) => d.id === ev.doc) ?? null,
      item: ev.item,
      printed: ev.printed,
      confidence: ev.confidence,
      drift: null,
      elements: subject.elements.length,
      evidenceStatus: "committed",
    });
  }
  return [...pending, ...committedEvidence];
}

export function boxesOf(
  s: State,
  doc: string,
): ReadonlyMap<string, "open" | "accepted" | "committed"> {
  const out = new Map<string, "open" | "accepted" | "committed">();
  for (const ev of s.evidence.values()) {
    if (ev.doc !== doc) continue;
    const prev = out.get(ev.item);
    if (ev.status === "open" || !prev) out.set(ev.item, ev.status);
  }
  for (const st of s.staged.values()) {
    if (st.source?.doc === doc && (st.open || out.get(st.source.item) !== "open")) {
      out.set(st.source.item, st.open ? "open" : "accepted");
    }
  }
  return out;
}

/* ------------------------------------------------------------------ PDF page & crop */

export function PdfPage(p: {
  doc: PdfDoc;
  active?: string | null;
  boxes: ReadonlyMap<string, "open" | "accepted" | "committed">;
  onPick?: (item: string) => void;
  crop?: readonly [width: number, height: number];
}) {
  const [w, h] = p.doc.page;
  const at = p.doc.items.find((i) => i.id === p.active);
  const clamp = (v: number, size: number, max: number) =>
    Math.max(0, Math.min(max - size, v - size / 2));
  const view =
    p.crop && at
      ? ([
          clamp(at.x + at.w / 2, p.crop[0], w),
          clamp(at.y, p.crop[1], h),
          p.crop[0],
          p.crop[1],
        ] as const)
      : ([0, 0, w, p.crop ? (w * p.crop[1]) / p.crop[0] : h] as const);

  return (
    <figure className="r2s-pdf" data-crop={p.crop ? "" : undefined}>
      <svg viewBox={view.join(" ")} role="img" aria-label={p.doc.title}>
        <rect width={w} height={h} className="r2s-pdf-paper" />
        {p.doc.rules.map(([x1, y1, x2, y2], i) => (
          <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} className="r2s-pdf-rule" />
        ))}
        {p.doc.items.map((item) => {
          const box = p.boxes.get(item.id);
          return (
            <g
              key={item.id}
              data-box={box}
              data-active={p.active === item.id || undefined}
              onClick={box && p.onPick ? () => p.onPick!(item.id) : undefined}
            >
              {box && (
                <rect
                  x={item.x - 2}
                  y={item.y - item.size}
                  width={item.w}
                  height={item.h}
                  className="r2s-pdf-box"
                />
              )}
              <text
                x={item.x}
                y={item.y}
                fontSize={item.size}
                fontWeight={item.strong ? 600 : 400}
                data-markup={item.markup || undefined}
              >
                {item.text}
              </text>
            </g>
          );
        })}
      </svg>
      {!p.crop && (
        <figcaption className="flex items-baseline justify-between gap-2 text-ink-2">
          <span className="truncate">
            <span className="font-mono">{p.doc.file}</span> · {p.doc.title}
          </span>
          <Chip dashed hint="Stand-in submittal vector plate rendered from parsed text boxes">
            stand-in page
          </Chip>
        </figcaption>
      )}
    </figure>
  );
}

/* ------------------------------------------------------------------ Evidence & Review drawer */

type ListEntry = ChangeItem | { readonly head: string };

const groupLabel = (c: ChangeItem) =>
  c.kind === "pea"
    ? `Pea read ${c.doc?.file ?? "a document"}`
    : c.kind === "human"
      ? "Staged by you"
      : c.kind === "drift"
        ? "Revit moved"
        : "Committed evidence (persists on target)";

export function EvidenceReviewPanel(p: {
  selectedKey: TargetKey | null;
  onSelectKey: (key: TargetKey) => void;
  onLocateTarget: (key: TargetKey) => void;
}) {
  const s = useWork();
  const changes = useMemo(() => changesOf(s), [s]);
  // Default to the famous low-confidence MCA misread (`38.2` vs `33.2`) when nothing is picked.
  const defaultChange = useMemo(
    () =>
      changes.find((c) => c.confidence !== null && c.confidence < 0.8 && c.open) ??
      changes.find((c) => c.open) ??
      changes[0] ??
      null,
    [changes],
  );
  const current = changes.find((c) => c.key === p.selectedKey) ?? defaultChange;

  const [said, setSaid] = useState<string | null>(null);
  const inboxRef = useRef<HTMLDivElement>(null);

  const advance = (from: ChangeItem) => {
    const open = changes.filter((c) => c.open && c.key !== from.key);
    const next = open.find((c) => changes.indexOf(c) > changes.indexOf(from)) ?? open[0];
    if (next) p.onSelectKey(next.key);
  };

  const verdict = (yes: boolean) => {
    if (!current || current.kind === "drift" || current.kind === "committed-evidence") return;
    if (yes && current.open) accept([current.key]);
    if (!yes) unstage([current.key]);
    advance(current);
  };

  useKeys(
    [
      { chord: "A", label: "Accept Pea reading", run: () => verdict(true) },
      { chord: "X", label: "Drop staged change", run: () => verdict(false) },
    ],
    inboxRef,
  );

  const nodes = useMemo(
    () =>
      [...Map.groupBy(changes, groupLabel)].map(
        ([head, items]): Node<ListEntry> => ({
          key: `head:${head}`,
          item: { head },
          children: items.map((item) => ({ key: item.key, item })),
        }),
      ),
    [changes],
  );

  const of = useCollection<ListEntry>({
    nodes,
    text: (e) => ("head" in e ? e.head : `${e.name} ${e.label} ${e.from} ${e.to}`),
    selected: new Set(current ? [current.key] : []),
    onPick: (key) => {
      if (key.startsWith("head:")) return;
      p.onSelectKey(key as TargetKey);
    },
    marks: (e) =>
      "head" in e || e.drift === null ? {} : { damage: `Revit ${e.drift || "blank"}` },
  });

  const subject = current ? subjectOf(current.key) : null;
  const boxes = useMemo(
    () => (current?.doc ? boxesOf(s, current.doc.id) : new Map()),
    [s, current?.doc],
  );

  const listedSchedules = useMemo(() => {
    if (!subject) return [];
    const out = new Map<string, string[]>();
    for (const el of subject.elements) {
      const tag = el.params.PE_G___TagInstance ?? "untagged";
      const homes = s.schedules.filter(
        (sch) =>
          sch.def.fields.some(
            (f) =>
              f.ParameterName === subject.param ||
              f.CombinedParameters?.some((part) => part.ParameterName === subject.param),
          ) && rowsOf(sch.def).some((r) => r.members.includes(el)),
      );
      if (homes.length === 0) {
        out.set("unlisted in schedules", [...(out.get("unlisted in schedules") ?? []), tag]);
      } else {
        for (const home of homes) {
          out.set(home.def.name, [...(out.get(home.def.name) ?? []), tag]);
        }
      }
    }
    return [...out];
  }, [s, subject]);

  const unreadPdfs = PDFS.filter((d) => boxesOf(s, d.id).size === 0);
  const mismatch =
    current?.printed && current.kind === "pea" && current.printed !== current.to
      ? current.printed
      : null;

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[310px_1fr] gap-3">
      {/* Left column: Change & Evidence Inbox */}
      <div className="flex min-h-0 flex-col border-r border-line pr-2">
        <div ref={inboxRef} className="min-h-0 flex-1 overflow-hidden">
          <List
            of={of}
            label="Changes and Evidence"
            search="always"
            empty={<p className="p-gutter text-ink-2">Nothing staged, nothing moved.</p>}
            row={(e) =>
              "head" in e
                ? { title: e.head }
                : {
                    title: (
                      <>
                        <strong className="font-strong">{e.name}</strong> · {e.label}
                      </>
                    ),
                    sub: (
                      <span
                        className="font-mono"
                        data-tone={e.kind === "pea" ? "pea" : undefined}
                        data-staged={e.kind === "human" ? "human" : undefined}
                      >
                        {e.kind === "committed-evidence" ? (
                          <span>
                            {e.to} · {e.doc?.pageLabel ?? "PDF"}
                          </span>
                        ) : (
                          <>
                            <ValueDiff from={e.from} to={e.to} />
                            {e.confidence !== null && e.confidence < 0.8
                              ? ` · ${e.confidence.toFixed(2)}!`
                              : ""}
                          </>
                        )}
                      </span>
                    ),
                    meta:
                      e.elements > 1
                        ? `×${e.elements}`
                        : e.kind === "committed-evidence"
                          ? "pinned"
                          : e.home === "type"
                            ? "type"
                            : undefined,
                    trail:
                      e.kind === "drift" ? (
                        <Button kind="quiet" label="re-read" onPress={() => reread([e.key])} />
                      ) : e.kind === "committed-evidence" ? (
                        <Chip>verified</Chip>
                      ) : (
                        <span className="flex items-center">
                          {e.kind === "pea" && e.open && (
                            <Button
                              kind="quiet"
                              iconOnly
                              icon="✓"
                              label="Accept (A)"
                              onPress={() => accept([e.key])}
                            />
                          )}
                          {e.kind === "pea" && !e.open && <span data-tone="pea">✓</span>}
                          <Button
                            kind="quiet"
                            iconOnly
                            icon="×"
                            label="Drop (X)"
                            onPress={() => unstage([e.key])}
                          />
                        </span>
                      ),
                  }
            }
          />
        </div>
        <div className="grid flex-none gap-1 border-t border-line pt-2">
          {unreadPdfs.map((doc) => (
            <Button
              key={doc.id}
              kind="framed"
              label={`Pea: read ${doc.file}`}
              hint="Stand-in for Pea reading parsed PDF boxes into this Work"
              onPress={() => setSaid(`Pea staged ${peaReads(doc.id)} readings from ${doc.file}`)}
            />
          ))}
          <span className="flex items-center justify-between gap-2 text-ink-2">
            <span className="font-mono">A accepts · X drops</span>
            {said && <span className="truncate text-ink">{said}</span>}
          </span>
        </div>
      </div>

      {/* Right column: Zoomed PDF Crop + Reach + Persistent Provenance */}
      <div className="grid min-h-0 content-start gap-3 overflow-auto pr-1">
        {current && subject ? (
          <>
            <section className="grid gap-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p>
                  <strong className="font-strong">{current.name}</strong> · {current.label}
                </p>
                <Button
                  kind="quiet"
                  label="Locate in sheet"
                  nav="out"
                  onPress={() => p.onLocateTarget(current.key)}
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="font-mono text-title"
                  data-tone={current.kind === "pea" ? "pea" : undefined}
                  data-staged={current.kind === "human" ? "human" : undefined}
                >
                  {current.kind === "committed-evidence" ? (
                    <span>{current.to}</span>
                  ) : (
                    <ValueDiff from={current.from} to={current.to} />
                  )}
                </span>
                {current.evidenceStatus === "committed" && (
                  <Chip tone="done">committed · target evidence retained</Chip>
                )}
              </div>

              {current.kind !== "drift" && current.kind !== "committed-evidence" && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {current.open && (
                    <Button kind="commit" label="Accept" hint="A" onPress={() => verdict(true)} />
                  )}
                  {mismatch && (
                    <Button
                      kind="framed"
                      label={`Fix to printed ${mismatch}`}
                      hint="Replace Pea's misread with the printed submittal value"
                      onPress={() => {
                        stage(
                          "human",
                          `corrected ${current.name} ${current.label} to ${mismatch}`,
                          [{ targets: [current.key], value: mismatch }],
                        );
                      }}
                    />
                  )}
                  <Button label="Drop" hint="X" onPress={() => verdict(false)} />
                  {current.kind === "pea" && !current.open && (
                    <span data-tone="pea">accepted · ready to commit</span>
                  )}
                </div>
              )}
            </section>

            {current.doc && (
              <section className="grid gap-2">
                <div className="flex flex-wrap items-baseline gap-x-3 font-mono">
                  <span>
                    printed{" "}
                    <strong className="font-strong">
                      {current.printed ??
                        current.doc.items.find((i) => i.id === current.item)?.text ??
                        "—"}
                    </strong>
                  </span>
                  {current.kind === "pea" && (
                    <span data-tone={mismatch ? "alarm" : "pea"}>Pea {current.to}</span>
                  )}
                  {current.confidence !== null && (
                    <span data-tone={current.confidence < 0.8 ? "alarm" : undefined}>
                      confidence {current.confidence.toFixed(2)}
                    </span>
                  )}
                </div>
                <PdfPage doc={current.doc} active={current.item} boxes={boxes} crop={[300, 112]} />
                <PdfPage
                  doc={current.doc}
                  active={current.item}
                  boxes={boxes}
                  onPick={(item) => {
                    const hit = [...s.evidence.entries()].find(
                      ([, ev]) => ev.item === item && ev.doc === current.doc!.id,
                    )?.[0];
                    if (hit) p.onSelectKey(hit);
                  }}
                />
              </section>
            )}

            {current.drift !== null && (
              <section
                className="grid gap-1 rounded-(--radius) border border-line p-2"
                data-tone="alarm"
              >
                <p className="font-strong">Revit moved under this Work.</p>
                <p className="font-mono">
                  read {readOf(s, current.key) || "blank"} · Revit now {current.drift || "blank"}
                  {current.kind !== "drift" ? ` · staged ${current.to || "blank"}` : ""}
                </p>
                <div>
                  <Button label="Re-read from Revit" onPress={() => reread([current.key])} />
                </div>
              </section>
            )}

            <section className="grid gap-1 border-t border-line pt-2">
              <p className="text-ink-2">
                {subject.home === "type"
                  ? `Type target · reaches ${subject.elements.length} element${subject.elements.length === 1 ? "" : "s"} across ${listedSchedules.length} schedule${listedSchedules.length === 1 ? "" : "s"}`
                  : "Instance target · reaches this element only"}
              </p>
              {listedSchedules.map(([name, tags]) => (
                <p key={name} className="flex gap-2">
                  <span className="w-48 flex-none truncate text-ink-2">{name}</span>
                  <span className="min-w-0 font-mono">{tags.join("  ")}</span>
                </p>
              ))}
            </section>
          </>
        ) : (
          <p className="text-ink-2">
            Pick any staged edit, Pea reading, or committed target evidence.
          </p>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ Inline Combined Editor */

export function CombinedBarEditor(p: { cell: CellRead; tag: string }) {
  const sig = p.cell.parts.map((part) => `${part.param}=${part.cell.text}`).join("|");
  const [values, setValues] = useState<string[]>(() =>
    p.cell.parts.map((part) => (part.cell.text === VARIES ? "" : part.cell.text)),
  );

  useEffect(() => {
    setValues(p.cell.parts.map((part) => (part.cell.text === VARIES ? "" : part.cell.text)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- synced cleanly by constituent signature
  }, [sig]);

  const dirty = p.cell.parts.some(
    (part, idx) => (values[idx] ?? "") !== (part.cell.text === VARIES ? "" : part.cell.text),
  );

  const apply = () => {
    stage(
      "human",
      `${p.tag} · ${headerOf(p.cell.field)}`,
      p.cell.parts.map((part, idx) => ({
        targets: part.cell.targets,
        value: values[idx] ?? "",
      })),
    );
  };

  return (
    <div className="inline-flex items-center gap-1.5">
      {p.cell.parts.map((part, idx) => (
        <span key={part.param} className="inline-flex items-center gap-1">
          {idx > 0 && <span className="font-mono text-ink-2">×</span>}
          <Input
            aria-label={headerOf(part.cell.field)}
            value={values[idx] ?? ""}
            placeholder={part.cell.varies ? VARIES : headerOf(part.cell.field)}
            onChange={(e) => setValues((prev) => prev.with(idx, e.target.value))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                apply();
              }
            }}
            className="w-16 text-right font-mono"
          />
          {part.cell.unit && <span className="font-mono text-ink-mute">{part.cell.unit}</span>}
        </span>
      ))}
      <Button
        kind={dirty ? "commit" : "framed"}
        label="Stage"
        refusal={dirty ? null : "Edit a part first"}
        onPress={apply}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ Varies Popover */

export function VariesPopover(p: { cell: CellRead; tag: string; count: number }) {
  const [uniform, setUniform] = useState("");
  return (
    <Popover>
      <PopoverTrigger data-control="framed">
        grouped &lt;varies&gt; · {p.count} elements ▾
      </PopoverTrigger>
      <PopoverContent side="bottom" align="start" style={{ inlineSize: "340px" }}>
        <div className="grid gap-2 p-2">
          <p className="font-strong">
            {p.tag} · {headerOf(p.cell.field)} varies across {p.count} elements
          </p>
          <div className="grid gap-1 font-mono">
            {p.cell.spread.map(([val, n]) => (
              <div
                key={val || "__blank"}
                className="flex items-center justify-between border-b border-line pb-0.5"
              >
                <span>{val || "blank"}</span>
                <span className="text-ink-2">
                  {n} element{n === 1 ? "" : "s"}
                </span>
              </div>
            ))}
          </div>
          <div className="flex items-center gap-1.5 pt-1">
            <Input
              aria-label="Set uniform value for all elements in group"
              placeholder="Set all elements to…"
              value={uniform}
              onChange={(e) => setUniform(e.target.value)}
              className="flex-1 font-mono"
            />
            <Button
              kind="commit"
              label="Stage all"
              refusal={uniform.trim() ? null : "Type a value first"}
              onPress={() => {
                stage("human", `uniform ${p.tag} · ${headerOf(p.cell.field)} = ${uniform}`, [
                  { targets: p.cell.targets, value: uniform },
                ]);
                setUniform("");
              }}
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/* ------------------------------------------------------------------ Void-cell → Standards Handoff */

export function VoidHandoffLink(p: { paramName: string; familyName?: string }) {
  const missingCount = missingFamilyCountOf(p.paramName);
  const href = `/proto-r2-standards?adopt=${encodeURIComponent(p.paramName)}`;
  return (
    <span className="inline-flex items-center gap-2">
      <Chip dashed tone="caution">
        void · {p.paramName}
      </Chip>
      <span className="text-ink-2">
        {p.familyName
          ? `${p.familyName} lacks ${p.paramName} (${missingCount} loaded families missing)`
          : `${missingCount} loaded families lack ${p.paramName}`}
      </span>
      <a href={href} data-control="commit" className="inline-flex items-center gap-1 no-underline">
        Share {p.paramName} into {missingCount} families → Standards
      </a>
    </span>
  );
}

/* ------------------------------------------------------------------ Commit Button */

export function CommitButton({ only }: { only?: ReadonlySet<TargetKey> }) {
  const s = useWork();
  const plan = commitPlan(s, only);
  const total = plan.write.length + plan.stale.length;
  return (
    <span className="flex flex-none items-center gap-1">
      <Button
        kind="quiet"
        label="Undo"
        refusal={s.steps.length ? null : "Nothing to undo"}
        hint={s.steps.at(-1)?.says}
        onPress={() => void undo()}
      />
      <Button
        name="--pe.proto.r2sheet.commit"
        kind="commit"
        label={`Write ${total} to Revit`}
        refusal={
          total
            ? null
            : plan.open.length
              ? "Accept Pea readings in Evidence & Review before writing"
              : "Nothing staged"
        }
        plan={() => ({
          sentence: `Write ${plan.write.length} target values to ${plan.elements} elements in one Revit transaction. Target-owned PDF evidence stays attached after commit.`,
          rows: [
            ...plan.write.slice(0, 8).map((k) => {
              const subject = subjectOf(k);
              return (
                <span key={k}>
                  {subject.name} · {labelOf(s, subject.param)}{" "}
                  <span className="font-mono">
                    <ValueDiff from={readOf(s, k)} to={s.staged.get(k)?.value} />
                  </span>
                  {subject.elements.length > 1 ? ` · ${subject.elements.length} elements` : ""}
                </span>
              );
            }),
            ...(plan.write.length > 8 ? [`and ${plan.write.length - 8} more`] : []),
            ...(plan.stale.length
              ? [
                  <span key="stale" data-tone="alarm">
                    {plan.stale.length} refused: Revit moved under them. Re-read first.
                  </span>,
                ]
              : []),
            ...(plan.open.length
              ? [
                  <span key="open" data-tone="pea">
                    {plan.open.length} unreviewed Pea readings stay staged.
                  </span>,
                ]
              : []),
          ],
          apply: () => {
            const receipt = commit(only);
            return {
              kind: receipt.ok ? "ok" : "refused",
              text: receipt.says,
              detail: receipt.lines.join("\n"),
            };
          },
        })}
      />
    </span>
  );
}

export const MarkKey = () => (
  <span className="flex flex-none items-center gap-3 text-ink-2">
    <span>
      <b className="font-strong text-ink">bold</b> yours
    </span>
    <span data-tone="pea">pea’s</span>
    <span data-tone="alarm">Revit moved</span>
  </span>
);
