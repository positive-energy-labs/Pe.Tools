/**
 * A · Timetable. One schedule fills the window like a page of a timetable. Values and Structure are
 * two lenses on the same schedule; the jump palette moves between schedules; the active cell's
 * facts sit in one fixed bar; everything pending in the Work sits in a dock below, with its PDF.
 */
import { useMemo, useRef, useState } from "react";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Chip, Empty, Input, Switcher, useKeys } from "@pe/ui/write";
import { PDFS } from "./fixtures/project.ts";
import { adoptSpec, cellOf, factsOf, locate, rowsOf, useWork, type TargetKey } from "./model.ts";
import {
  ChangeList,
  CommitButton,
  JumpPalette,
  MarkKey,
  PdfPage,
  PendingMarks,
  boxesOf,
  openJump,
} from "./parts.tsx";
import { FactBar, Sheet, type ActiveCell } from "./sheet.tsx";
import { capture } from "./spec.ts";
import { PlanView, SpecJson, SpecOutline } from "./specui.tsx";
import type { VariantProps } from "./mount.tsx";

export function Timetable({ search, go }: VariantProps) {
  const s = useWork();
  const schedule =
    s.schedules.find((x) => x.id === search.schedule) ??
    s.schedules.find((x) => x.id === "fan") ??
    s.schedules[0]!;
  const lens = search.lens === "structure" ? "structure" : "values";
  const [active, setActive] = useState<ActiveCell | null>(null);
  const [filter, setFilter] = useState("");
  const [hidden, setHidden] = useState(false);
  const [touched, setTouched] = useState(false);
  const [landed, setLanded] = useState<{ rowId: string; columnKey: string } | null>(null);
  // The picked change rides the address, like every selection (N5).
  const change = (search.change as TargetKey | undefined) ?? null;
  const filterBox = useRef<HTMLDivElement>(null);
  const facts = factsOf(s, schedule);
  const at = s.schedules.indexOf(schedule);
  const step = (by: number) =>
    go({ schedule: s.schedules[(at + by + s.schedules.length) % s.schedules.length]!.id });
  const hiddenCount = schedule.def.fields.filter((f) => f.IsHidden).length;

  useKeys([
    { chord: "Mod+G", label: "Go to schedule", run: openJump },
    { chord: "Alt+ArrowDown", label: "Next schedule", run: () => step(1) },
    { chord: "Alt+ArrowUp", label: "Previous schedule", run: () => step(-1) },
    {
      chord: "/",
      label: "Filter rows",
      run: () => filterBox.current?.querySelector("input")?.focus(),
    },
  ]);

  // The page beside the list: the active cell's source, else the picked change's, else any page Pea read.
  const liveActive =
    active && active.schedule.id === schedule.id
      ? cellOf(s, schedule.def, active.row, active.cell.field)
      : null;
  const source = liveActive?.staged?.source ?? (change ? s.staged.get(change)?.source : undefined);
  const doc = PDFS.find((d) => d.id === source?.doc) ?? PDFS.find((d) => boxesOf(s, d.id).size > 0);
  const boxes = useMemo(() => (doc ? boxesOf(s, doc.id) : new Map()), [s, doc]);

  const pick = (key: TargetKey) => {
    const hit = locate(s, key, schedule.id);
    if (hit) setLanded({ rowId: hit.rowId, columnKey: hit.columnKey });
    go({
      change: key,
      ...(hit && (hit.schedule !== schedule.id || lens !== "values")
        ? { schedule: hit.schedule, lens: undefined }
        : {}),
    });
  };
  const pickBox = (item: string) => {
    const key = [...s.staged].find(
      ([, st]) => st.source?.item === item && st.source.doc === doc?.id,
    )?.[0];
    if (key) pick(key);
  };

  return (
    <>
      <Split
        id="sf-a-dock"
        axis="column"
        sized={{ side: "end", px: 300 }}
        startSide={{ floor: 260 }}
        endSide={{ floor: 120, fold: "Pending" }}
        start={
          <Pane head={false} body="flush" scroll="clip">
            <div className="sf-rail">
              <Button
                kind="quiet"
                iconOnly
                icon="‹"
                label="Previous schedule (Alt+↑)"
                onPress={() => step(-1)}
              />
              <Button label="Jump to schedule" hint="Ctrl+G" onPress={openJump}>
                <strong className="font-strong">{schedule.def.name}</strong>
                <span className="text-ink-mute">
                  {at + 1}/{s.schedules.length}
                </span>
              </Button>
              <Button
                kind="quiet"
                iconOnly
                icon="›"
                label="Next schedule (Alt+↓)"
                onPress={() => step(1)}
              />
              <span className="flex min-w-0 items-center gap-2 text-ink-2">
                <span className="font-mono">
                  {facts.sheets.length ? facts.sheets.join(" ") : "on no sheet"}
                </span>
                <span>{facts.rows ? `${facts.rows} rows` : "empty"}</span>
                <span>{schedule.def.itemized ? "itemized" : "grouped by tag"}</span>
                <PendingMarks {...facts} />
              </span>
              <span className="ml-auto flex min-w-0 items-center gap-2">
                {lens === "values" && (
                  <>
                    <span ref={filterBox} className="w-40">
                      <Input
                        type="search"
                        aria-label="Filter rows"
                        placeholder="filter rows  /"
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                      />
                    </span>
                    <Button
                      kind="quiet"
                      label="pending only"
                      pressed={touched}
                      hint="Rows carrying a staged edit, a Pea reading or drift"
                      onPress={() => setTouched(!touched)}
                    />
                    <Button
                      kind="quiet"
                      label={`hidden ${hiddenCount}`}
                      pressed={hidden}
                      refusal={hiddenCount ? null : "This schedule hides no fields"}
                      hint="Show the fields Revit hides; a view of this page only"
                      onPress={() => setHidden(!hidden)}
                    />
                  </>
                )}
                <Switcher
                  label="Lens"
                  value={lens}
                  options={[
                    { value: "values", label: "Values", hint: "The cells Revit prints" },
                    {
                      value: "structure",
                      label: "Structure",
                      hint: "The portable spec behind the columns",
                    },
                  ]}
                  onChange={(v) => go({ lens: v === "structure" ? v : undefined })}
                />
              </span>
            </div>
            {lens === "values" ? (
              <>
                <FactBar active={active?.schedule.id === schedule.id ? active : null} />
                <Sheet
                  key={schedule.id}
                  schedule={schedule}
                  filter={filter}
                  showHidden={hidden}
                  touchedOnly={touched}
                  landed={landed}
                  onActive={setActive}
                  empty={
                    rowsOf(schedule.def).length === 0 ? (
                      <Empty
                        story="scope"
                        exit="Place tagged equipment in the model, or check the tag filter under Structure."
                      >
                        No element in the model passes this schedule’s filters.
                      </Empty>
                    ) : (
                      <Empty story="filter" exit="Clear the filter or turn off pending only.">
                        {rowsOf(schedule.def).length} rows, none match.
                      </Empty>
                    )
                  }
                />
              </>
            ) : schedule.spec ? (
              <Split
                id="sf-a-structure"
                axis="row"
                sized={{ side: "end", px: 420 }}
                start={
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="sf-facts">
                      <span className="flex items-baseline gap-2">
                        <span className="font-mono">{schedule.spec}.json</span>
                        <span className="text-ink-2">
                          drag to reorder · a fragment edits every schedule that includes it
                        </span>
                      </span>
                      <span className="text-ink-2">&nbsp;</span>
                    </div>
                    <div className="min-h-0 flex-1 overflow-auto p-gutter" data-scroll="">
                      <SpecOutline path={schedule.spec} />
                    </div>
                  </div>
                }
                end={
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-line">
                    <div
                      className="max-h-48 flex-none overflow-auto border-b border-line p-gutter"
                      data-scroll=""
                    >
                      <PlanView path={schedule.spec} />
                    </div>
                    <SpecJson key={schedule.spec} path={schedule.spec} />
                  </div>
                }
              />
            ) : (
              <CaptureOffer scheduleId={schedule.id} />
            )}
          </Pane>
        }
        end={
          <Pane
            title={`Pending in this Work · ${s.staged.size} staged · ${s.drift.size} moved`}
            actions={<CommitButton />}
            body="flush"
            scroll="clip"
          >
            <div className="flex min-h-0 flex-1">
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="min-h-0 flex-1">
                  <ChangeList selected={change} onPick={pick} />
                </div>
                <div className="flex h-row flex-none items-center justify-between gap-2 border-t border-line px-gutter">
                  <MarkKey />
                  {s.receipts[0] && (
                    <span className="truncate text-ink-2">last: {s.receipts[0].says}</span>
                  )}
                </div>
              </div>
              {doc && (
                <div className="flex w-[52%] max-w-200 flex-none gap-2 border-l border-line p-gutter">
                  <div className="flex min-w-0 flex-1 flex-col">
                    <PdfPage
                      doc={doc}
                      active={source?.doc === doc.id ? source.item : null}
                      boxes={boxes}
                      onPick={pickBox}
                      crop={[330, 150]}
                    />
                  </div>
                  <div className="flex w-56 flex-none flex-col">
                    <PdfPage
                      doc={doc}
                      active={source?.doc === doc.id ? source.item : null}
                      boxes={boxes}
                      onPick={pickBox}
                    />
                  </div>
                </div>
              )}
            </div>
          </Pane>
        }
      />
      <JumpPalette current={schedule.id} onPick={(id) => go({ schedule: id })} />
    </>
  );
}

/** A schedule the firm has no spec for: capture its structure, and see which runs fold into fragments. */
function CaptureOffer({ scheduleId }: { scheduleId: string }) {
  const s = useWork();
  const schedule = s.schedules.find((x) => x.id === scheduleId)!;
  const captured = useMemo(() => capture(s.texts, schedule.def), [s.texts, schedule.def]);
  return (
    <div className="grid content-start gap-2 p-gutter">
      <p>
        <strong className="font-strong">{schedule.def.name}</strong> has no firm spec. Capturing
        reads its structure, never its values.
      </p>
      <p className="flex flex-wrap items-center gap-1 text-ink-2">
        {captured.folded.length
          ? "Runs equal to firm fragments fold into includes:"
          : "No run of fields equals a firm fragment."}
        {captured.folded.map((name) => (
          <Chip key={name}>$include {name}</Chip>
        ))}
      </p>
      <div>
        <Button
          kind="commit"
          label="capture as a spec"
          onPress={() =>
            adoptSpec(
              schedule.id,
              `Captured/${schedule.def.name.replace(/ Schedule$/, "")}`,
              captured.text,
            )
          }
        />
      </div>
    </div>
  );
}
