/**
 * Furniture the variants share beside the sheet: the change list (staged edits, Pea's readings,
 * drift), the commit button, the PDF page with its boxes, and the schedule jump palette.
 */
import { useMemo, type ReactNode } from "react";
import { List, Palette, useCollection, type Node } from "@pe/ui/list";
import { Button, Chip, ValueDiff } from "@pe/ui/write";
import { PDFS, type PdfDoc } from "./fixtures/project.ts";
import {
  accept,
  commit,
  commitPlan,
  factsOf,
  labelOf,
  readOf,
  reread,
  subjectOf,
  undo,
  unstage,
  useWork,
  type ProjectSchedule,
  type State,
  type TargetKey,
} from "./model.ts";

/* ------------------------------------------------------------------ changes */

export interface Change {
  readonly key: TargetKey;
  readonly kind: "pea" | "human" | "drift";
  /** The element's tag or the type's name. */
  readonly name: string;
  readonly label: string;
  readonly home: "instance" | "type";
  readonly from: string;
  readonly to: string;
  readonly open: boolean;
  readonly doc: PdfDoc | null;
  readonly item: string | null;
  readonly confidence: number | null;
  readonly drift: string | null;
  readonly elements: number;
}

export function changesOf(s: State): readonly Change[] {
  const keys = new Set<TargetKey>([...s.staged.keys(), ...s.drift.keys()]);
  return [...keys].map((key): Change => {
    const st = s.staged.get(key);
    const subject = subjectOf(key);
    return {
      key,
      kind: st ? st.by : "drift",
      name: subject.name,
      label: labelOf(s, subject.param),
      home: subject.home,
      from: readOf(s, key),
      to: st?.value ?? s.drift.get(key) ?? "",
      open: st?.open ?? false,
      doc: st?.source ? (PDFS.find((d) => d.id === st.source!.doc) ?? null) : null,
      item: st?.source?.item ?? null,
      confidence: st?.source?.confidence ?? null,
      drift: s.drift.get(key) ?? null,
      elements: subject.elements.length,
    };
  });
}

type Entry = Change | { readonly head: string };
const groupOf = (c: Change) =>
  c.kind === "pea"
    ? `Pea read ${c.doc?.file ?? "a document"}`
    : c.kind === "human"
      ? "Staged by you"
      : "Revit moved";

/**
 * Every pending thing in the Work as one list: a row is one write target, never a cell, so a type
 * edit is one row however many schedule rows show it.
 */
export function ChangeList(p: {
  selected?: TargetKey | null;
  onPick: (key: TargetKey) => void;
  /** Only these targets (a schedule's own). */
  only?: ReadonlySet<TargetKey>;
  empty?: ReactNode;
}) {
  const s = useWork();
  const changes = useMemo(
    () => changesOf(s).filter((c) => !p.only || p.only.has(c.key)),
    [s, p.only],
  );
  const nodes = useMemo(
    () =>
      [...Map.groupBy(changes, groupOf)].map(
        ([head, items]): Node<Entry> => ({
          key: `head:${head}`,
          item: { head },
          children: items.map((item) => ({ key: item.key, item })),
        }),
      ),
    [changes],
  );
  const of = useCollection<Entry>({
    nodes,
    text: (e) => ("head" in e ? e.head : `${e.name} ${e.label} ${e.from} ${e.to}`),
    selected: new Set(p.selected ? [p.selected] : []),
    onPick: (key) => p.onPick(key as TargetKey),
    marks: (e) =>
      "head" in e || e.drift === null ? {} : { damage: `Revit ${e.drift || "blank"}` },
  });
  return (
    <List
      of={of}
      label="Changes"
      search="always"
      empty={p.empty ?? <p className="p-gutter text-ink-2">Nothing staged, nothing moved.</p>}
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
                  <ValueDiff from={e.from} to={e.to} />
                  {e.confidence !== null && e.confidence < 0.8
                    ? ` · read ${e.confidence.toFixed(2)}`
                    : ""}
                </span>
              ),
              meta: e.elements > 1 ? `×${e.elements}` : e.home === "type" ? "type" : undefined,
              trail:
                e.kind === "drift" ? (
                  <Button kind="quiet" label="re-read" onPress={() => reread([e.key])} />
                ) : (
                  <span className="flex items-center">
                    {e.kind === "pea" && e.open && (
                      <Button
                        kind="quiet"
                        iconOnly
                        icon="✓"
                        label="accept"
                        onPress={() => accept([e.key])}
                      />
                    )}
                    {e.kind === "pea" && !e.open && <span data-tone="pea">✓</span>}
                    <Button
                      kind="quiet"
                      iconOnly
                      icon="×"
                      label="drop"
                      onPress={() => unstage([e.key])}
                    />
                  </span>
                ),
            }
      }
    />
  );
}

/** The one write that leaves the route: review what will be written, then commit (P2). */
export function CommitButton({ only }: { only?: ReadonlySet<TargetKey> }) {
  const s = useWork();
  const plan = commitPlan(s, only);
  const total = plan.write.length + plan.stale.length;
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Button
        kind="quiet"
        label="undo"
        refusal={s.steps.length ? null : "Nothing to undo"}
        hint={s.steps.at(-1)?.says}
        onPress={() => void undo()}
      />
      <Button
        name="--pe.proto.schedules.commit"
        kind="commit"
        label={`write ${total} to Revit`}
        refusal={
          total
            ? null
            : plan.open.length
              ? "Only unreviewed Pea readings are staged"
              : "Nothing staged"
        }
        plan={() => ({
          sentence: `Write ${plan.write.length} values to ${plan.elements} elements in one Revit transaction.`,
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
                    {plan.stale.length} will be refused: Revit moved under them. Re-read first.
                  </span>,
                ]
              : []),
            ...(plan.open.length
              ? [
                  <span key="open" data-tone="pea">
                    {plan.open.length} Pea readings are unreviewed and stay staged.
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

/* ------------------------------------------------------------------ the PDF page */

/**
 * One parsed page with its boxes. The page is a stand-in drawn from the fixture's text items, the
 * way a parse returns them; a box Pea read is outlined, and the active one is ringed.
 */
export function PdfPage(p: {
  doc: PdfDoc;
  active?: string | null;
  boxes: ReadonlyMap<string, "open" | "accepted">;
  onPick?: (item: string) => void;
  /** Draw only the neighbourhood of the active box, large enough to read at a glance. */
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
    <figure className="sf-pdf" data-crop={p.crop ? "" : undefined}>
      <svg viewBox={view.join(" ")} role="img" aria-label={p.doc.title}>
        <rect width={w} height={h} className="sf-pdf-paper" />
        {p.doc.rules.map(([x1, y1, x2, y2], i) => (
          <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} className="sf-pdf-rule" />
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
                  className="sf-pdf-box"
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
          <Chip
            dashed
            hint="Drawn from fixture text items; a real page is the parser's image with the same boxes"
          >
            stand-in page
          </Chip>
        </figcaption>
      )}
    </figure>
  );
}

/** The boxes on a document that carry one of Pea's staged readings, and whether each is still open. */
export function boxesOf(s: State, doc: string): ReadonlyMap<string, "open" | "accepted"> {
  const out = new Map<string, "open" | "accepted">();
  for (const st of s.staged.values())
    if (st.source?.doc === doc && (st.open || out.get(st.source.item) !== "open"))
      out.set(st.source.item, st.open ? "open" : "accepted");
  return out;
}

/* ------------------------------------------------------------------ jump */

export const JUMP_ID = "sf-jump";
export const openJump = () =>
  (document.getElementById(JUMP_ID) as HTMLDialogElement | null)?.showModal();

/** Every schedule in the project, one keystroke away: name, sheets, rows, and what is pending in it. */
export function JumpPalette({
  current,
  onPick,
}: {
  current: string;
  onPick: (id: string) => void;
}) {
  const s = useWork();
  const nodes = useMemo(
    () => s.schedules.map((sch): Node<ProjectSchedule> => ({ key: sch.id, item: sch })),
    [s.schedules],
  );
  const facts = useMemo(() => new Map(s.schedules.map((sch) => [sch.id, factsOf(s, sch)])), [s]);
  const of = useCollection<ProjectSchedule>({
    nodes,
    mode: "fuzzy",
    text: (sch) => `${sch.def.name} ${sch.id} ${(facts.get(sch.id)?.sheets ?? []).join(" ")}`,
    selected: new Set([current]),
    onPick: (key) => {
      (document.getElementById(JUMP_ID) as HTMLDialogElement | null)?.close();
      onPick(key);
    },
  });
  return (
    <Palette
      id={JUMP_ID}
      of={of}
      label="Jump to schedule"
      search={{ label: "Schedule", placeholder: "name, sheet or tag prefix" }}
      row={(sch) => {
        const f = facts.get(sch.id)!;
        return {
          title: sch.def.name,
          sub: `${sch.def.category} · ${f.sheets.length ? f.sheets.join(", ") : "on no sheet"}${sch.spec ? "" : " · no firm spec"}`,
          meta: f.rows ? `${f.rows} rows` : "empty",
          trail: <PendingMarks {...f} />,
        };
      }}
    />
  );
}

/** A schedule's pending counts as marks: bold yours, pea Pea's, alarm drift. Nothing when calm. */
export function PendingMarks(f: { staged: number; pea: number; drift: number }) {
  if (!f.staged && !f.pea && !f.drift) return null;
  return (
    <span className="flex gap-1 font-mono">
      {f.staged > 0 && <span data-staged="human">{f.staged}</span>}
      {f.pea > 0 && <span data-tone="pea">{f.pea}</span>}
      {f.drift > 0 && <span data-tone="alarm">{f.drift}</span>}
    </span>
  );
}

/** The key under a list or rail: mark plus word, no sentences (I6). */
export const MarkKey = () => (
  <span className="flex flex-none items-center gap-3 text-ink-2">
    <span>
      <b className="font-strong text-ink">bold</b> yours
    </span>
    <span data-tone="pea">pea’s</span>
    <span data-tone="alarm">Revit moved</span>
  </span>
);
