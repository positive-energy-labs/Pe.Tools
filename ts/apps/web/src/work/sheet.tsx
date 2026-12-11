import { useState } from "react";
import { writeSettingTier, type ExecutionTarget } from "@pe/host-contracts/agent";
import { schemaOf, type SheetSlot } from "@pe/host-contracts/agent/slots";
import {
  decode,
  type SubjectRefCode,
} from "../../../../packages/host-contracts/src/agent/subject-ref.ts";
import { useMention } from "@pe/web-kernel/attention";
import { List, useCollection } from "@pe/ui/list";
import { Button, Cell, Empty, OutcomeLine, type Outcome } from "@pe/ui/write";
import { useCommand } from "./use-command";
import { cellProps, workCellAt, type WorkDoor } from "./cell-handle";
import {
  bindingPath,
  homeHandle,
  sheetCells,
  typedCells,
  type CalcCell,
  type Choice,
} from "./sheet-model";
import type { WorkOutcome } from "./use-work";

/**
 * Plain `<Sheet>` over `useWork()` + `useCommand()` (ADR 0067, Contract 3) on write's `Cell`. A Work
 * row stages through the cell handle; a setting row holds a local draft its tier buttons save.
 */
export interface SheetProps {
  readonly slot: SheetSlot;
  readonly work: WorkDoor | null;
  readonly read?: unknown;
  readonly rows?: readonly string[];
  readonly target?: ExecutionTarget | null;
  readonly search?: Record<string, unknown>;
  readonly readOnly?: string | null;
  readonly onWorkOutcome?: (outcome: WorkOutcome) => void;
  readonly onSettingSaved?: () => void;
}

const layerWord = (cell: CalcCell) => (cell.ref ? `${cell.source} ${cell.ref}` : cell.source);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const subjectRow = (row: string | undefined) =>
  row !== undefined && decode(row).ok ? (row as SubjectRefCode) : null;
const choiceValue = (c: Choice) => (c.clear ? null : (c.value ?? c.key));

/** Choice cells pick from list's collection inside the cell's own popover (write `pick`). */
function Choices(p: { label: string; choices: readonly Choice[]; choose: (v: unknown) => void }) {
  const of = useCollection({
    nodes: p.choices.map((item) => ({ key: item.key, item })),
    text: (c) => c.label,
    refused: (c) => c.disabled ?? null,
    onPick: (key) => p.choose(choiceValue(p.choices.find((c) => c.key === key)!)),
  });
  return (
    <div className="w-56">
      <List of={of} label={p.label} row={(c) => ({ title: c.label, sub: c.description })} />
    </div>
  );
}

function SheetRow(p: {
  cell: CalcCell;
  work: WorkDoor | null;
  draft: boolean;
  read: unknown;
  readOnly?: string | null;
  onWorkOutcome?: (outcome: WorkOutcome) => void;
  onSaveSetting: Parameters<typeof homeHandle>[2];
}) {
  const { cell } = p;
  const mention = useMention();
  const schema = schemaOf(cell.domain);
  const [draft, setDraft] = useState<{
    value: unknown;
    baseSha256: Partial<Record<string, string | null>>;
  } | null>(null);
  const [said, setSaid] = useState<Outcome | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const setting = cell.setting;
  const refused = (text: string) => ({ kind: "refused", text }) as const;

  // A setting row's commit stages its draft here; a Work row's goes through the Work handle.
  const door = setting
    ? {
        staged: draft ? ("human" as const) : undefined,
        locked: p.readOnly ?? null,
        commit: (value: unknown) => {
          const parsed =
            value === null ? { success: true as const, data: null } : schema.safeParse(value);
          if (!parsed.success) return refused(parsed.error.issues[0]?.message ?? "Invalid value");
          setDraft((prev) => ({
            value: parsed.data,
            baseSha256:
              prev?.baseSha256 ??
              Object.fromEntries(setting.tiers.map((tier) => [tier.tier, tier.sha256])),
          }));
          return null;
        },
      }
    : p.work
      ? cellProps(
          workCellAt(p.work, bindingPath(cell.binding, cell.row), {
            readOnly: p.readOnly,
            onOutcome: p.onWorkOutcome,
            draft: p.draft,
          }),
          schema,
        )
      : { locked: p.readOnly ?? "Work is unavailable", commit: () => null };

  const save = async (tier: NonNullable<CalcCell["setting"]>["tiers"][number]) => {
    if (!setting || !draft) return setSaid(refused("Type a value or clear it before saving"));
    setSaving(tier.tier);
    const home = homeHandle(
      ["setting", setting.owner, tier.tier, ...setting.path],
      p.read,
      p.onSaveSetting,
      draft.baseSha256[tier.tier],
    );
    const failure = await home.stage(draft.value);
    setSaid(
      failure
        ? refused(`Not saved: ${failure.message}`)
        : { kind: "ok", text: `${draft.value === null ? "Cleared" : "Saved"} at ${tier.tier}` },
    );
    if (!failure) setDraft(null);
    setSaving(null);
  };

  const field = cell.field;
  const label = setting ? `${cell.label}: value to save` : cell.label;
  const choices = cell.choices;
  const format = (v: unknown) =>
    field
      ? String((v as Record<string, unknown> | null)?.[field] ?? "—")
      : (choices?.find((c) => !c.clear && same(choiceValue(c), v))?.label ??
        (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v)));
  const parse = (text: string) =>
    field
      ? { [field]: Number(text) }
      : text.trim() === ""
        ? setting && schema.safeParse("").success
          ? ""
          : null
        : cell.numeric
          ? Number(text)
          : text;

  return (
    <div
      {...mention(subjectRow(cell.row))}
      className="contents"
      data-sheet-cell={cell.label}
      data-sheet-address={cell.row === undefined ? cell.binding : `${cell.binding}:${cell.row}`}
      data-source={cell.source}
      data-drift={cell.drift || undefined}
    >
      <span className="min-w-0 truncate">{cell.label}</span>
      <Cell
        {...door}
        {...{ label, format, parse, unit: cell.unit }}
        value={draft ? draft.value : cell.value}
        model={cell.source === "work" ? cell.model : cell.value}
        locked={cell.refusal ?? door.locked}
        pick={choices && ((choose) => <Choices label={label} choices={choices} choose={choose} />)}
      />
      {/* The save outcome takes the source word's place, so it lands without moving the grid. */}
      <span className="min-w-0 truncate text-ink-2" data-input-source={cell.source}>
        {said ? (
          <OutcomeLine {...said} />
        ) : (
          `${layerWord(cell)}${setting && draft ? ` · saved ${cell.value ?? "—"}` : ""}`
        )}
      </span>
      <span className="flex">
        {setting?.tiers.map((tier) => (
          <Button
            key={tier.tier}
            kind="quiet"
            label={`Save ${cell.label} at the ${tier.tier} home`}
            busy={saving === tier.tier}
            refusal={tier.home ? null : (tier.notFound ?? `No ${tier.tier} home`)}
            onPress={() => void save(tier)}
          >
            {tier.tier}
          </Button>
        ))}
      </span>
    </div>
  );
}

export function Sheet({
  slot,
  work,
  read,
  rows,
  target = null,
  search = {},
  readOnly,
  onWorkOutcome,
  onSettingSaved,
}: SheetProps) {
  const [typedOnly, setTypedOnly] = useState(false);
  const settingCmd = useCommand();
  const effectiveRows = rows ?? [
    ...new Set(
      Object.entries(slot.bindings).flatMap(([name, b]) =>
        b.per === "subject" && !b.rows
          ? Object.keys(
              ((work?.doc as Record<string, unknown> | undefined)?.[name] ?? {}) as object,
            )
          : [],
      ),
    ),
  ];

  const cells = sheetCells(slot, { rows: effectiveRows, work: work?.doc ?? null, read });
  const shown = typedOnly ? typedCells(cells) : cells;
  const from = read !== undefined ? slot.from?.(read, search) : null;
  const empty = slot.empty?.(read ?? null);
  const said = read !== undefined ? slot.note?.(read) : null;

  const onSaveSetting: Parameters<typeof homeHandle>[2] = async (request) => {
    const dest: ExecutionTarget = target?.kind === "document" ? target : { kind: "host" };
    const outcome = await settingCmd.run(writeSettingTier, dest, { ...request });
    onSettingSaved?.();
    if (outcome.kind === "failed") throw Error(outcome.error);
    if (outcome.kind === "held") throw Error(outcome.notice);
  };

  const note = said ? (
    <p role="note" className="min-w-0 text-ink-2" data-sheet-note="">
      {said}
    </p>
  ) : null;
  if (empty)
    return (
      <>
        {note}
        <p className="text-ink-2">{empty}</p>
      </>
    );

  return (
    <section aria-label="Sheet" className="flex min-w-0 flex-col items-start gap-1">
      {from?.href ? (
        <a href={from.href} className="min-w-0 truncate text-ink-2" data-sheet-from="">
          {from.says}
        </a>
      ) : from ? (
        <p className="min-w-0 text-ink-2" data-sheet-from="">
          {from.says}
        </p>
      ) : null}
      {note}
      <Button
        kind="quiet"
        pressed={typedOnly}
        label={typedOnly ? "Show every cell" : "Show typed cells only"}
        onPress={() => setTypedOnly(!typedOnly)}
      >
        typed only ({typedCells(cells).length})
      </Button>
      {!cells.length ? (
        <Empty story="scope" exit="Open a subject to list its cells">
          Nothing on this sheet yet
        </Empty>
      ) : !shown.length ? (
        <Empty story="filter" exit="Show every cell to type one">
          No typed cells
        </Empty>
      ) : (
        <div className="grid w-full grid-cols-[minmax(min(10rem,33%),1fr)_minmax(4.5rem,9rem)_fit-content(6rem)_auto] items-center gap-x-1.5 gap-y-1">
          {shown.map((cell) => (
            <SheetRow
              key={`${cell.binding}:${cell.row ?? ""}`}
              cell={cell}
              work={work}
              draft={slot.draft === true}
              read={read}
              readOnly={readOnly}
              onWorkOutcome={onWorkOutcome}
              onSaveSetting={onSaveSetting}
            />
          ))}
        </div>
      )}
    </section>
  );
}
