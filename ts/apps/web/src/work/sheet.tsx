import { useState } from "react";
import {
  canonicalRouteInput,
  documentReadingKey,
  writeSettingTier,
  type DocumentKey,
  type ExecutionTarget,
  type Reading,
  type ReadingState,
} from "@pe/host-contracts/agent";
import { schemaOf, type SheetSlot } from "@pe/host-contracts/agent/slots";
import {
  decode,
  type SubjectRefCode,
} from "../../../../packages/host-contracts/src/agent/subject-ref.ts";
import { HOST_RPC_DOCUMENT_KEY_HEADER } from "@pe/host-contracts/operation-types";
import { useMention } from "@pe/kit/lang/attention";
import { Button } from "@pe/kit/lang/button";
import { StateCell } from "@pe/kit/lang/cell";
import { FieldOptionSelect, pickerOptions } from "#/host/field-options";
import { peClient } from "#/host/pe-client";
import type { FieldOptionsData } from "#/work/host-reading";
import { useReading } from "./use-reading";
import { useCommand } from "./use-command";
import { workCellAt, type WorkDoor } from "./cell-handle";
import {
  bindingPath,
  homeHandle,
  sheetCells,
  typedCells,
  type CalcCell,
  type SettingWriteRequest,
} from "./sheet-model";
import type { WorkOutcome } from "./use-work";

/**
 * Plain `<Sheet>` over `useWork()` + `useReading()` + `useCommand()` (ADR 0067, Contract 3).
 * Replaces `route/slots/sheet/pane.tsx` for every migrated route (`rooms`, `settings`,
 * `duct-systems`, `fans`) with zero Route-Kernel imports.
 */
export interface SheetProps {
  readonly slot: SheetSlot;
  readonly work: WorkDoor | null;
  readonly read?: unknown;
  readonly reading?: ReadingState<unknown>;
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

function useFieldOptions(
  target: DocumentKey | null,
  key: string | undefined,
  context: Record<string, string>,
): Reading<FieldOptionsData> {
  const readKey =
    target && key ? canonicalRouteInput({ kind: "field-options", target, key, context }) : null;
  const { value, error, loading } = useReading<FieldOptionsData>(
    readKey,
    async (signal) => {
      if (!target || !key) throw Error("No field options scope");
      const response = await peClient.response(
        "operation.call",
        {
          body: { key: "revit.catalog.field-options", request: { key, context } },
        },
        {
          headers: { [HOST_RPC_DOCUMENT_KEY_HEADER]: encodeURIComponent(target) },
          signal,
        },
      );
      if (!response.ok) throw Error(`Field options refused (${response.status})`);
      return (await response.json()) as FieldOptionsData;
    },
    {
      matches: (event) =>
        target !== null && event.kind === "reading" && event.key === documentReadingKey(target),
    },
  );
  if (!readKey) return { state: "absent" };
  if (error) return { state: "failed", message: error, previous: value };
  if (loading && !value) return { state: "loading", requestId: readKey, deadline: 0 };
  if (value) return { state: "ready", observation: value };
  return { state: "absent" };
}

function SheetRow({
  cell,
  slot,
  work,
  read,
  reading,
  target,
  readOnly,
  onWorkOutcome,
  onSaveSetting,
}: {
  cell: CalcCell;
  slot: SheetSlot;
  work: WorkDoor | null;
  read: unknown;
  reading: ReadingState<unknown>;
  target: ExecutionTarget | null;
  readOnly?: string | null;
  onWorkOutcome?: (outcome: WorkOutcome) => void;
  onSaveSetting: (request: SettingWriteRequest) => Promise<void>;
}) {
  const mention = useMention();
  const subject = subjectRow(cell.row);
  const [draft, setDraft] = useState<{
    value: unknown;
    baseSha256: Partial<Record<string, string | null>>;
  } | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const schema = schemaOf(cell.domain);
  const domain = cell.domain;
  const optionInput =
    domain.kind === "options"
      ? typeof domain.input === "function"
        ? domain.input(read)
        : domain.input
      : null;
  const docKey = target?.kind === "document" ? target.key : null;
  const optionsReading = useFieldOptions(
    docKey,
    typeof optionInput?.key === "string" ? optionInput.key : undefined,
    optionInput?.context ?? {},
  );
  const options = pickerOptions(optionsReading);
  const setting = cell.setting;
  const setSettingDraft = (value: unknown) =>
    setDraft((prev) => ({
      value,
      baseSha256:
        prev?.baseSha256 ??
        Object.fromEntries((setting?.tiers ?? []).map((tier) => [tier.tier, tier.sha256])),
    }));

  const handle = (() => {
    if (!setting) {
      if (!work) {
        return {
          owner: { route: "work", label: "Work" },
          value: {},
          facts: {},
          freshness: "current" as const,
          refusal: readOnly ?? "Work is unavailable",
          stage: async () => ({ code: "unavailable", message: readOnly ?? "Work is unavailable" }),
          clear: async () => ({ code: "unavailable", message: readOnly ?? "Work is unavailable" }),
          accept: async () => null,
          deny: async () => null,
          undo: async () => null,
          delete: async () => null,
          transitions: () => [],
        };
      }
      const workHandle = workCellAt(work, bindingPath(cell.binding, cell.row), {
        readOnly,
        onOutcome: onWorkOutcome,
        draft: slot.draft === true,
      });
      return {
        ...workHandle,
        stage: async (value: unknown, history?: { label?: string }) => {
          const parsed = schema.safeParse(value);
          return parsed.success
            ? workHandle.stage(parsed.data, history)
            : { code: "invalid", message: parsed.error.issues[0]?.message ?? "Invalid value" };
        },
      };
    }
    return {
      owner: { route: setting.owner, label: "unsaved" },
      value: draft ? { edit: { value: draft.value, by: "human" as const } } : {},
      facts: {},
      freshness: "current" as const,
      refusal: readOnly ?? null,
      transitions: () => [
        {
          kind: "clear" as const,
          run: async () => {
            setSettingDraft(null);
            return null;
          },
        },
      ],
      clear: async () => {
        setSettingDraft(null);
        return null;
      },
      accept: async () => null,
      deny: async () => {
        setSettingDraft(null);
        return null;
      },
      undo: async () => null,
      delete: async () => {
        setSettingDraft(null);
        return null;
      },
      stage: async (value: unknown) => {
        if (value === null) {
          setSettingDraft(null);
          return null;
        }
        const parsed = schema.safeParse(value);
        if (!parsed.success) return { message: parsed.error.issues[0]?.message ?? "Invalid value" };
        setSettingDraft(parsed.data);
        return null;
      },
    };
  })();

  const save = async (tier: NonNullable<CalcCell["setting"]>["tiers"][number]) => {
    const value = draft?.value;
    if (!setting) return;
    if (value === undefined) return setSaid("Type a value or clear it before saving");
    setSaving(tier.tier);
    const door = homeHandle(
      ["setting", setting.owner, tier.tier, ...setting.path],
      read,
      onSaveSetting,
      draft?.baseSha256[tier.tier],
    );
    const failure = await door.stage(value);
    setSaid(
      failure
        ? `Not saved: ${failure.message}`
        : `${value === null ? "Cleared" : "Saved"} at ${tier.tier}`,
    );
    if (!failure) setDraft(null);
    setSaving(null);
  };

  const under = cell.source === "work" ? cell.model : cell.value;
  const field = cell.field;
  const choices =
    cell.choices &&
    cell.value != null &&
    !cell.choices.some((c) => !c.clear && same(c.value ?? c.key, cell.value))
      ? [
          ...cell.choices,
          {
            key: "standing",
            label: typeof cell.value === "string" ? cell.value : JSON.stringify(cell.value),
            value: cell.value,
            disabled: "not offered now",
          },
        ]
      : cell.choices;

  return (
    <div
      {...mention(subject)}
      className="contents"
      data-sheet-cell={cell.label}
      data-sheet-address={cell.row === undefined ? cell.binding : `${cell.binding}:${cell.row}`}
      data-source={cell.source}
      data-drift={cell.drift || undefined}
    >
      <span className="min-w-0 truncate">{cell.label}</span>
      <span className="block h-(--item-h) min-w-0">
        <StateCell
          cell={handle}
          value={reading}
          label={cell.setting ? `${cell.label}: value to save` : cell.label}
          model={under}
          source={layerWord(cell)}
          scale="row"
          {...(cell.refusal || (domain.kind === "options" && domain.mode === "constraint")
            ? { capReason: cell.refusal ?? "Choose an option from the list" }
            : {})}
          {...(cell.note ? { note: cell.note } : {})}
          {...(cell.unit ? { unit: { label: cell.unit } } : {})}
          {...(cell.numeric || field ? { numeric: cell.numeric ?? {} } : {})}
          {...(field
            ? {
                format: (v: unknown) =>
                  String((v as Record<string, unknown> | null)?.[field] ?? "—"),
                parse: (text: string) => ({ [field]: Number(text) }),
              }
            : cell.setting
              ? {
                  parse: (text: string) =>
                    text.trim() === ""
                      ? schema.safeParse("").success
                        ? ""
                        : null
                      : cell.numeric
                        ? Number(text)
                        : text,
                }
              : {})}
          {...(choices
            ? {
                options: choices,
                current:
                  choices.find((c) => !c.clear && same(c.value ?? c.key, cell.value))?.key ??
                  (cell.value == null ? choices.find((c) => c.clear)?.key : undefined) ??
                  null,
              }
            : {})}
        />
        {domain.kind === "options" ? (
          <FieldOptionSelect
            items={options.items}
            value={typeof cell.value === "string" ? cell.value : undefined}
            placeholder={`${cell.label} options`}
            status={options.status}
            disabled={!!handle.refusal}
            onChange={(option) =>
              void handle.stage(domain.persist === "label" ? option.label : option.value)
            }
          />
        ) : null}
      </span>
      <span className="t-small min-w-0 truncate text-ink-2" data-input-source={cell.source}>
        {layerWord(cell)}
        {cell.setting && draft ? ` · saved ${cell.value ?? "—"}` : ""}
      </span>
      <span>
        {cell.setting?.tiers.map((tier) => (
          <Button
            key={tier.tier}
            kind="quiet"
            label={`Save ${cell.label} at the ${tier.tier} home`}
            busy={saving === tier.tier}
            {...(tier.home ? {} : { refusal: tier.notFound ?? `No ${tier.tier} home` })}
            onPress={() => void save(tier)}
          >
            {tier.tier}
          </Button>
        ))}
      </span>
      {said ? (
        <p role="status" className="col-span-full text-ink-2">
          {said}
        </p>
      ) : null}
    </div>
  );
}

export function Sheet({
  slot,
  work,
  read,
  reading = { state: "ready", value: read },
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

  const cells = sheetCells(slot, {
    rows: effectiveRows,
    work: work?.doc ?? null,
    read,
  });
  const shown = typedOnly ? typedCells(cells) : cells;
  const from = read !== undefined ? slot.from?.(read, search) : null;
  const empty = slot.empty?.(read ?? null);
  const said = read !== undefined ? slot.note?.(read) : null;

  const onSaveSetting = async (request: SettingWriteRequest) => {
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
    <section aria-label="Sheet" className="flex min-w-0 flex-col gap-1 t-small">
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
        <p className="text-ink-2">Nothing on this sheet yet: open a subject to list its cells.</p>
      ) : !shown.length ? (
        <p className="text-ink-2">No typed cells; show every cell to type one.</p>
      ) : (
        <div className="grid grid-cols-[minmax(min(10rem,45%),1fr)_minmax(0,9rem)_fit-content(6rem)_auto] items-center gap-x-2 gap-y-1">
          {shown.map((cell) => (
            <SheetRow
              key={`${cell.binding}:${cell.row ?? ""}`}
              cell={cell}
              slot={slot}
              work={work}
              read={read}
              reading={reading}
              target={target}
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
