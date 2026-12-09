import { useContext, useState } from "react";
import {
  familyCellKey,
  showFamilyCell,
  type FamilyCellState,
  type FamilyCellValue,
  type MeasuredDisplayUnit,
} from "@pe/host-contracts/agent";
import { CellHost, useCollectionCell, type CellCollection } from "@pe/kit/lang/cell";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Popover, PopoverContent } from "@pe/kit/lang/popover";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { ReadCell } from "@pe/kit/table";
import { useCellNavigation } from "@pe/kit/table";
import { cellFromDraft, StateCell, type CellRefusal, type CellTransition } from "@pe/kit/lang/cell";
import type { MeasuredAnswer } from "#/host/measured-parse";
import { Button } from "@pe/kit/lang/button";
import type { FamilyCellAddress } from "@pe/host-contracts/agent";
import type { Refusal } from "#/route/refusal";
export type ProposeFamilyCell = (
  address: FamilyCellAddress,
  value: FamilyCellValue,
  current: string,
) => Promise<Refusal | null>;
import { cn, focusQuiet } from "@pe/kit/lib/utils";

import type {
  TypeRow,
  ParamColumn,
} from "../../../../packages/host-contracts/src/agent/families-read";
export type {
  TypeRow,
  ParamColumn,
} from "../../../../packages/host-contracts/src/agent/families-read";

const YES_NO = ["Yes", "No"] as const;
const unitLock = (unit: MeasuredDisplayUnit | null | undefined): string | null =>
  unit && (!unit.typeId || unit.refusal)
    ? (unit.refusal ??
      "Revit did not report this measured parameter's display unit, so this cell cannot be edit.")
    : null;

/**
 * Whether a patch can express a change to this cell — the one thing that decides if it is editable.
 * A patch writes `types.<typeName>.<parameter>` on the family document, so an unresolved parameter
 * (not on this family), a project binding (the value lives on instances, not in the family) and a
 * formula-driven parameter (the family computes it) are all outside what a patch can say.
 */
function patchable(row: TypeRow, key: string): boolean {
  const scope = row.scopes[key];
  const storageType = row.storageTypes[key];
  return (
    Boolean(scope) &&
    (storageType === "String" || storageType === "Integer" || storageType === "Double") &&
    scope !== "Unresolved" &&
    scope !== "ProjectBindingOnly" &&
    row.formulas[key] !== "Present"
  );
}

/** What a cell's value MEANS — the title text, so a read-only cell still explains itself. */
function cellReason(row: TypeRow, key: string, instance: boolean): string {
  const scope = row.scopes[key];
  if (!scope || scope === "Unresolved")
    return "This parameter does not exist on this family, so there is nothing to read and nothing a profile could change here.";
  if (scope === "ProjectBindingOnly")
    return "Bound at the PROJECT, not owned by the family. The value lives on placed instances; editing the family will not move it.";
  if (row.formulas[key] === "Present")
    return "Driven by a formula inside the family — the number shown is what the formula resolved to for this type, not an authored value.";
  if (row.storageTypes[key] === "ElementId")
    return "This value refers to a Revit element. A typed name or ID cannot safely select that element here.";
  if (!row.storageTypes[key] || row.storageTypes[key] === "None")
    return "This parameter has no declared writable storage type.";
  const what = instance
    ? `the INSTANCE DEFAULT this type hands every instance placed from it`
    : `this type's authored value`;
  const observed = row.values[key] ? ` — ${row.values[key]}` : " — blank";
  return `Type "${row.typeName}" of ${row.familyName}: ${what}${observed} currently. Type to stage your value. Clear restores the model value. Plan generates the spec from staged values only.`;
}

export type LiveCells = CellCollection<FamilyCellState>;

/** One parameter cell: subscribed to its own key, so a Work change redraws it and nothing else. */
export function ParamCell({
  row,
  col,
  live,
  propose,
  parse,
}: {
  row: TypeRow;
  col: ParamColumn;
  live: LiveCells;
  propose: ProposeFamilyCell;
  parse?: (unit: MeasuredDisplayUnit | null | undefined, text: string) => Promise<MeasuredAnswer>;
}) {
  // Identity by NAME (ruling, msg-authority-family-identity): a cell keys on the family's
  // name, never its element id, which Revit reissues on every reload.
  const address = { familyName: row.familyName, typeName: row.typeName, parameter: col.name };
  const key = familyCellKey(address);
  const cell = useCollectionCell(live, key);
  const scopeOf = row.scopes[col.key];
  const value = row.values[col.key] ?? "";
  const unresolved = !scopeOf || scopeOf === "Unresolved";
  const reason = cellReason(row, col.key, col.isInstance);
  // The owning handle supplies the clear control for this rendered Work revision.
  const transitions = cell
    ? live.at(key).transitions({
        label: `Clear ${address.familyName} / ${address.typeName} / ${address.parameter}`,
      })
    : undefined;
  const yesNo = row.yesNos ? row.yesNos[col.key] : col.yesNo;
  const displayUnit = row.displayUnits ? row.displayUnits[col.key] : col.displayUnit;
  const noUnit = unitLock(displayUnit);
  if (patchable(row, col.key) && noUnit)
    return (
      <ProposalCell
        current={value}
        reason={reason}
        cell={cell}
        transitions={transitions}
        lock={noUnit}
      />
    );
  if (patchable(row, col.key) && yesNo) {
    return (
      <YesNoCell
        name={col.name}
        current={value}
        cell={cell}
        reason={reason}
        onPick={(choice) =>
          propose(address, { value: choice, storageType: row.storageTypes[col.key]! }, value)
        }
      />
    );
  }
  if (patchable(row, col.key)) {
    return (
      <ProposalCell
        current={value}
        reason={reason}
        cell={cell}
        transitions={transitions}
        // A refused write puts the cell back and says why on it (25 item 3).
        measured={
          displayUnit && parse
            ? {
                displayUnit,
                parse: (text) => parse(displayUnit, text),
              }
            : undefined
        }
        onCommit={(next) => {
          const storageType = row.storageTypes[col.key]!;
          if (next.unit === undefined && storageType !== "String") {
            const text = next.value.trim();
            const number = Number(text);
            const valid =
              storageType === "Integer"
                ? /^[+-]?\d+$/.test(text) &&
                  Number.isInteger(number) &&
                  number >= -2147483648 &&
                  number <= 2147483647
                : text !== "" && Number.isFinite(number);
            if (!valid)
              return Promise.resolve({
                message:
                  storageType === "Integer"
                    ? "Enter a whole number within the Revit integer range."
                    : "Enter a finite number.",
              });
          }
          return propose(address, { ...next, storageType }, value).then(
            (refusal) => refusal ?? null,
          );
        }}
      />
    );
  }
  if (cell?.edit != null)
    return (
      <ProposalCell
        current={value}
        reason={reason}
        cell={cell}
        transitions={transitions}
        lock={reason}
      />
    );
  return (
    <ReadCell
      value={unresolved ? "" : value || "—"}
      reason={reason}
      /* A project binding and a formula are FACTS about where a value lives, not
                 alarms — they get quiet ink and spend no meaning role. Formula-driven was
                 `--cat-lichen`, a TAXONOMY colour carrying a value fact; the language has no
                 "derived" role to move it to, so it drops to the ink ladder
                 and separates from a project binding by italic rather than by hue. */
      className={cn(
        scopeOf === "ProjectBindingOnly" && "italic text-ink-mute",
        row.formulas[col.key] === "Present" && "text-ink-2",
      )}
      data-tone={value === "Positive Energy" ? "pea" : undefined}
    />
  );
}

/** A Yes/No parameter is a closed choice; its Work refusal stays on the same cell. */
function YesNoCell({
  name,
  current,
  cell,
  reason,
  onPick,
}: {
  name: string;
  current: string;
  cell: FamilyCellState | undefined;
  reason: string;
  onPick: (choice: string) => ReturnType<ProposeFamilyCell>;
}) {
  const [refused, setRefused] = useState<string | undefined>();
  const [open, setOpen] = useState(false);
  const [initial, setInitial] = useState("");
  const host = useContext(CellHost);
  const move = useCellNavigation();
  const rung = cell?.edit;
  const shown = rung ? showFamilyCell(rung.value) : current;
  const close = () => {
    setOpen(false);
    focusQuiet(host?.current);
  };
  return (
    <span className="relative block w-full min-w-0">
      <TooltipHint content={`${name} is Yes/No: pick Yes or No`}>
        <button
          type="button"
          tabIndex={-1}
          data-cell-editor=""
          data-cell-query=""
          data-tone={refused != null ? "alarm" : undefined}
          data-wash={refused != null ? "" : undefined}
          className="flex h-(--item-h) w-full min-w-0 items-center justify-between gap-1 px-1 face-mono"
          onClick={(event) => {
            setInitial(event.currentTarget.dataset.query ?? "");
            delete event.currentTarget.dataset.query;
            setOpen(true);
          }}
        >
          <StateCell
            {...cellFromDraft(cell ?? { edit: null }, {
              value: shown,
              modelValue: current || "(blank)",
              note: reason,
              scale: "row",
            })}
          />
          <span aria-hidden className="text-ink-2">
            ▾
          </span>
        </button>
      </TooltipHint>
      {open ? (
        <Popover open onOpenChange={(next) => (next ? undefined : close())}>
          <PopoverContent
            anchor={host?.current ?? undefined}
            aria-label={`${name} (Yes/No)`}
            className="flex w-[min(14rem,var(--available-width))] flex-col overflow-hidden p-1"
          >
            <Command<CommandItem & { choice: string }>
              label={`${name} (Yes/No)`}
              initialQuery={initial}
              autoFocus
              groups={[
                {
                  key: "yes-no",
                  label: "",
                  items: YES_NO.map((choice) => ({
                    value: choice,
                    label: choice,
                    selected: choice === shown,
                    choice,
                  })),
                },
              ]}
              empty="no choices"
              onPick={({ choice }) => {
                close();
                void onPick(choice)
                  .then((refusal) => setRefused(refusal?.message))
                  .catch((error: unknown) =>
                    setRefused(error instanceof Error ? error.message : String(error)),
                  );
              }}
              onEscape={close}
              onTab={(back) => {
                close();
                return move?.(back ? "left" : "right") ?? false;
              }}
            />
          </PopoverContent>
        </Popover>
      ) : null}
      {refused ? (
        <span
          className="absolute inset-y-px right-px z-5 flex max-w-[75%] items-center overflow-hidden px-1"
          data-tone="caution"
          data-wash=""
        >
          <Button
            kind="quiet"
            label={refused}
            reason={`${refused} — click to dismiss`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setRefused(undefined)}
          >
            <span className="truncate italic" data-tone="caution">
              {refused}
            </span>
          </Button>
        </span>
      ) : null}
    </span>
  );
}

/** A staged parameter, its model baseline, author and clear control. Measured input keeps its unit. */
function ProposalCell({
  current,
  reason,
  cell,
  transitions,
  lock,
  onCommit,
  measured,
}: {
  current: string;
  reason: string;
  cell: FamilyCellState | undefined;
  /** The cell clear control over the families Work handle. */
  transitions?: readonly CellTransition[];
  /** Why a patch cannot write this cell; present, the cell draws locked and takes no typing. */
  lock?: string;
  /** Resolves to the write's refusal, if any: the kit then restores the drawn value and says it. */
  onCommit?: (value: Omit<FamilyCellValue, "storageType">) => Promise<CellRefusal | null>;
  /**
   * The measured kind, minus its staging door: what Revit answered stages as `{ value, unit }`
   * through the same `onCommit` as typed text, and the patch carries that object.
   */
  measured?: { displayUnit: MeasuredDisplayUnit; parse: (text: string) => Promise<MeasuredAnswer> };
}) {
  const move = useCellNavigation();
  const edit = cell?.edit;
  const shown = edit ? showFamilyCell(edit.value) : current;
  const note = edit
    ? `${edit.by === "pea" ? "Pea" : "You"} staged ${shown}. Nothing has reached Revit.`
    : reason;
  return (
    <span data-author={edit?.by} data-edit={edit ? "" : undefined}>
      <StateCell
        {...cellFromDraft(cell ?? { edit: null }, {
          value: shown,
          modelValue: current || "(blank)",
          note,
          scale: "row",
        })}
        cap={lock ? "locked" : "editable"}
        capReason={lock}
        transitions={transitions}
        placeholder={edit ? current : undefined}
        {...(lock || !onCommit
          ? {}
          : measured
            ? { measured: { ...measured, stage: onCommit } }
            : { onCommit: (text: string) => onCommit({ value: text }) })}
        onNavigate={(direction) => move?.(direction) ?? false}
      />
    </span>
  );
}
