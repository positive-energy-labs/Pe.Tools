/**
 * C · Review ledger. The Work is the subject, not a schedule. Left: every pending write and every
 * value Revit moved, across all schedules. Middle: the schedule the picked change lands in, on its
 * cell. Right: the evidence for that one change: the PDF box, the elements it reaches, the drift.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, Switcher, ValueDiff, useKeys } from "@pe/ui/write";
import { PDFS } from "./fixtures/project.ts";
import {
  accept,
  locate,
  peaReads,
  readOf,
  reread,
  rowsOf,
  subjectOf,
  unstage,
  useWork,
  type State,
  type TargetKey,
} from "./model.ts";
import {
  ChangeList,
  CommitButton,
  MarkKey,
  PdfPage,
  boxesOf,
  changesOf,
  type Change,
} from "./parts.tsx";
import { FactBar, Sheet, type ActiveCell } from "./sheet.tsx";
import type { VariantProps } from "./mount.tsx";

export function ReviewLedger({ search, go }: VariantProps) {
  const s = useWork();
  const changes = useMemo(() => changesOf(s), [s]);
  const change =
    changes.find((c) => c.key === search.change) ??
    changes.find((c) => c.open) ??
    changes[0] ??
    null;
  const [rowsShown, setRowsShown] = useState<"changed" | "all">("changed");
  const [active, setActive] = useState<ActiveCell | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const hit = change ? locate(s, change.key) : null;
  const schedule = s.schedules.find((x) => x.id === hit?.schedule) ?? null;
  // The sheet lands on the change's cell and the grid takes focus when it lands. A reviewer working
  // down the inbox keeps their hand there, so a move made from the inbox takes focus back.
  const inbox = useRef<HTMLDivElement>(null);
  const hand = useRef(false);
  const pick = (key: TargetKey) => {
    hand.current = true;
    go({ change: key });
  };
  /** After a verdict, land on the next reading still open, in list order. */
  const next = (from: Change) => {
    const open = changes.filter((c) => c.open && c.key !== from.key);
    const after = open.find((c) => changes.indexOf(c) > changes.indexOf(from)) ?? open[0];
    if (after) go({ change: after.key }, true);
  };
  const verdict = (yes: boolean) => {
    if (!change || change.kind === "drift") return;
    hand.current = inbox.current?.contains(document.activeElement) ?? false;
    if (yes && change.open) accept([change.key]);
    if (!yes) unstage([change.key]);
    next(change);
  };
  // Scoped to the list: on the sheet, A and X are letters typed into a cell.
  useKeys(
    [
      { chord: "A", label: "Accept the reading", run: () => verdict(true) },
      { chord: "X", label: "Drop the change", run: () => verdict(false) },
    ],
    inbox,
  );
  useEffect(() => {
    if (!hand.current) return;
    hand.current = false;
    const frame = requestAnimationFrame(() =>
      inbox.current?.querySelector<HTMLElement>("[role=listbox]")?.focus({ preventScroll: true }),
    );
    return () => cancelAnimationFrame(frame);
  }, [change?.key]);
  // A dropped or written change leaves the list; the address follows the one now shown.
  useEffect(() => {
    if (search.change && change && change.key !== search.change) go({ change: change.key }, true);
  }, [search.change, change, go]);

  const unread = PDFS.filter((d) => boxesOf(s, d.id).size === 0);
  return (
    <Split
      id="sf-c-inbox"
      axis="row"
      sized={{ side: "start", px: 340 }}
      startSide={{ floor: 260, fold: "Changes" }}
      start={
        <Pane
          title={`Changes · ${changes.filter((c) => c.open).length} to review`}
          body="flush"
          scroll="clip"
          actions={<CommitButton />}
        >
          <div ref={inbox} className="min-h-0 flex-1">
            <ChangeList selected={change?.key} onPick={pick} />
          </div>
          <div className="grid flex-none gap-1 border-t border-line p-gutter">
            {unread.map((doc) => (
              <span key={doc.id} className="flex items-center gap-2">
                <Button
                  label={`Pea: read ${doc.file}`}
                  hint="Stand-in for Pea reading a parsed PDF into this Work"
                  onPress={() =>
                    setSaid(`pea staged ${peaReads(doc.id)} readings from ${doc.file}`)
                  }
                />
              </span>
            ))}
            <span className="flex items-center justify-between gap-2">
              <MarkKey />
              <span className="truncate text-ink-2">{said ?? "A accepts · X drops"}</span>
            </span>
          </div>
        </Pane>
      }
      end={
        <Split
          id="sf-c-evidence"
          axis="row"
          sized={{ side: "end", px: 460 }}
          endSide={{ floor: 300, fold: "Evidence" }}
          start={
            <Pane
              title={schedule ? schedule.def.name : "No schedule shows this"}
              body="flush"
              scroll="clip"
              actions={
                <Switcher
                  label="Rows"
                  value={rowsShown}
                  options={[
                    { value: "changed", label: "Changed rows" },
                    { value: "all", label: "All rows" },
                  ]}
                  onChange={setRowsShown}
                />
              }
            >
              {schedule && hit ? (
                <>
                  <FactBar
                    active={active?.schedule.id === schedule.id ? active : null}
                    hint="The picked change is ringed. Edit here as on any sheet."
                  />
                  <Sheet
                    key={schedule.id}
                    schedule={schedule}
                    touchedOnly={rowsShown === "changed"}
                    landed={{ rowId: hit.rowId, columnKey: hit.columnKey }}
                    onActive={setActive}
                  />
                </>
              ) : (
                <Empty
                  story="scope"
                  exit={
                    changes.length
                      ? "Pick a change on the left."
                      : "Edit a schedule, or have Pea read a PDF."
                  }
                >
                  {changes.length
                    ? "No schedule in this project shows that parameter."
                    : "Nothing is staged and Revit has not moved."}
                </Empty>
              )}
            </Pane>
          }
          end={
            <Pane title="Evidence" body="inset">
              {change ? (
                <Evidence s={s} change={change} onVerdict={verdict} onPick={pick} />
              ) : (
                <p className="text-ink-2">Nothing to show.</p>
              )}
            </Pane>
          }
        />
      }
    />
  );
}

/** Why one change is what it is: where it was read, what it writes, and what Revit holds now. */
function Evidence({
  s,
  change,
  onVerdict,
  onPick,
}: {
  s: State;
  change: Change;
  onVerdict: (yes: boolean) => void;
  onPick: (key: TargetKey) => void;
}) {
  const subject = subjectOf(change.key);
  const boxes = useMemo(
    () => (change.doc ? boxesOf(s, change.doc.id) : new Map()),
    [s, change.doc],
  );
  const page = change.doc?.items.find((i) => i.id === change.item)?.text;
  // Which schedules list the elements this one write reaches.
  const listed = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const el of subject.elements) {
      const tag = el.params.PE_G___TagInstance ?? "untagged";
      const home = s.schedules.find(
        (sch) =>
          sch.def.fields.some(
            (f) =>
              f.ParameterName === subject.param ||
              f.CombinedParameters?.some((p) => p.ParameterName === subject.param),
          ) && rowsOf(sch.def).some((r) => r.members.includes(el)),
      );
      const name = home?.def.name ?? "on no schedule";
      out.set(name, [...(out.get(name) ?? []), tag]);
    }
    return [...out];
  }, [s, subject]);
  return (
    <div className="grid content-start gap-3">
      <section className="grid gap-1">
        <p>
          <strong className="font-strong">{change.name}</strong> · {change.label}
        </p>
        <p
          className="font-mono text-title"
          data-tone={change.kind === "pea" ? "pea" : undefined}
          data-staged={change.kind === "human" ? "human" : undefined}
        >
          <ValueDiff from={change.from} to={change.to} />
        </p>
        {change.kind !== "drift" && (
          <div className="flex items-center gap-1">
            {change.open && (
              <Button kind="commit" label="accept" hint="A" onPress={() => onVerdict(true)} />
            )}
            <Button label="drop" hint="X" onPress={() => onVerdict(false)} />
            {change.kind === "pea" && !change.open && (
              <span data-tone="pea">accepted · written at the next commit</span>
            )}
          </div>
        )}
      </section>

      {change.doc && (
        <section className="grid gap-1">
          <PdfPage doc={change.doc} active={change.item} boxes={boxes} crop={[300, 120]} />
          <PdfPage
            doc={change.doc}
            active={change.item}
            boxes={boxes}
            onPick={(item) => {
              const key = [...s.staged].find(
                ([, st]) => st.source?.item === item && st.source.doc === change.doc!.id,
              )?.[0];
              if (key) onPick(key);
            }}
          />
          <p className="flex flex-wrap items-baseline gap-x-3 font-mono">
            <span>
              page prints <strong className="font-strong">{page ?? "—"}</strong>
            </span>
            <span data-tone="pea">pea read {change.to}</span>
            <span
              data-tone={
                change.confidence !== null && change.confidence < 0.8 ? "caution" : undefined
              }
            >
              parser confidence {change.confidence?.toFixed(2)}
            </span>
          </p>
        </section>
      )}

      {change.drift !== null && (
        <section className="grid gap-1" data-tone="alarm">
          <p>Revit moved under this Work.</p>
          <p className="font-mono">
            read {readOf(s, change.key) || "blank"} · Revit now {change.drift || "blank"}
            {change.kind !== "drift" ? ` · staged ${change.to || "blank"}` : ""}
          </p>
          <div>
            <Button
              label="re-read"
              hint="Take Revit's value as the read; a staged edit stays staged over it"
              onPress={() => reread([change.key])}
            />
          </div>
        </section>
      )}

      <section className="grid gap-1">
        <p className="text-ink-2">
          {subject.home === "type"
            ? `One type parameter · writes ${subject.elements.length} elements`
            : "One instance parameter · writes this element"}
        </p>
        {listed.map(([name, tags]) => (
          <p key={name} className="flex gap-2">
            <span className="w-44 flex-none truncate text-ink-2">{name}</span>
            <span className="min-w-0 font-mono wrap-anywhere">{tags.join(" ")}</span>
          </p>
        ))}
      </section>
    </div>
  );
}
