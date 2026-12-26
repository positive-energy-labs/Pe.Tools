import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  authorLabel,
  canonicalTargetKey,
  cellPatches,
  familiesRouteState,
  familyCellAddress,
  PARAMETER_VALUES_ROUTE,
  parameterValuesDocSchema,
  parameterValuesWork,
  type CanonicalTarget,
  type CellWrite,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import {
  view as viewContract,
  type LoadedFamilyCell,
  type ParamColumn,
  type PivotFamily,
  type PivotRow,
  type TypeRow,
} from "@pe/host-contracts/agent/reads/families";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { putBackWords, type Written, type WrittenCell } from "@pe/host-contracts/put-back";
import {
  Grid,
  gridRefusalOf,
  type GridBand,
  type GridCellData,
  type GridCellEdit,
  type GridColumn,
  type GridRefusal,
} from "@pe/ui/grid";
import { Menu, useCollection } from "@pe/ui/list";
import { Pane } from "@pe/ui/pane";
import { Button, Empty, OutcomeLine, press, type Outcome } from "@pe/ui/write";
import { useMention } from "@pe/web-kernel/attention";
import { PutBack } from "@pe/web-kernel/put-back";
import { revitFamily } from "@pe/web-kernel/revit/element-target";
import { cellWords } from "#/work/cell-words";
import { ReviewedCommandButton } from "#/work/command-button";
import { ReviewList } from "#/work/review-list";
import { Choices, stageGridEdits } from "#/work/sheet";
import { useCommand } from "#/work/use-command";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const view = hostRead(viewContract);
type FamiliesViewData = z.output<typeof view.output>["value"];
const YES_NO = [
  { key: "Yes", label: "Yes", value: "Yes" },
  { key: "No", label: "No", value: "No" },
] as const;
const familiesWorks = {
  parameters: {
    route: PARAMETER_VALUES_ROUTE,
    schema: parameterValuesDocSchema,
    restoreLabel: "Restore recorded Parameter Values Work",
    bind: (_page: unknown, doc: DocumentKey | null) => (doc ? parameterValuesWork(doc) : null),
  },
} as const;

export const Route = createFileRoute("/families")({ component: FamiliesRoute });
function FamiliesRoute() {
  return (
    <WorkRoute
      route="families"
      work={{ schema: familiesRouteState.schema, restoreLabel: "Restore recorded Families Work" }}
      works={familiesWorks}
      screen={useFamiliesScreen}
    />
  );
}

const orBlank = (text: string) => (text.trim() ? text : "blank");
const canonicalOf = (t: TypeRow, c: LoadedFamilyCell): CanonicalTarget => ({
  ownerKind: "element-type",
  stableTargetId: t.typeUniqueId,
  parameterId: c.parameterId,
  scope: "type",
});
const observedOf = (
  doc: DocumentKey | null,
  t: TypeRow,
  p: ParamColumn,
  cell: LoadedFamilyCell,
) => ({
  ...cell,
  documentKey: doc ?? null,
  elementId: t.typeId,
  uniqueId: t.typeUniqueId,
  parameterName: p.name,
  storageType: t.storageTypes[p.key] ?? "String",
  elementLabel: `${t.familyName} ${t.typeName}`,
  scope: "type" as const,
  displayValue: cell.displayValue ?? t.values[p.key] ?? "unset",
});

function useFamiliesScreen(
  s: WorkSurface<"families", typeof familiesRouteState.schema, typeof familiesWorks>,
): WorkView {
  const { work, readOnly, say: setFailure } = s;
  const parametersWork = s.works.parameters;
  const { page, patch, document: documentKey, target } = s.place;
  const mention = useMention();
  const [scoping, setScoping] = useState(false);
  const [refusal, setRefusal] = useState<GridRefusal | null>(null);
  const core = useRead<FamiliesViewData>(view, target ? {} : null, { target });
  const readCmd = useCommand();
  const stopCmd = useCommand();
  const putBackCmd = useCommand();

  const data = core.data;
  const shown = data?.observation;
  const { rows, typeAt, typeByUid, paramByKey, visibleUids } = useMemo(() => {
    const joined: TypeRow[] = data
      ? data.rows.map((r) => ({ ...data.facts[r.familyId]!, ...r }))
      : [];
    return {
      rows: joined,
      typeAt: new Map(joined.map((r) => [r.key, r])),
      typeByUid: new Map(joined.filter((r) => r.typeUniqueId).map((r) => [r.typeUniqueId, r])),
      paramByKey: new Map((data?.params ?? []).map((p) => [p.key, p])),
      visibleUids: new Set(joined.map((r) => r.typeUniqueId).filter(Boolean)),
    };
  }, [data]);
  const pivotRows: readonly PivotRow[] = data?.pivotRows ?? [];
  const pivotFamilies: readonly PivotFamily[] = data?.pivotFamilies ?? [];
  const filter = work.doc?.scope.edit?.value ?? {
    categoryNames: [],
    familyNames: [],
    placementScope: "AllLoaded" as const,
  };
  const scopeCell = s.cellAt(["scope"]);
  const catalog = data?.catalog.families ?? [];
  const categories = data?.categories ?? [];
  type Choice = { group: "Categories" | "Families"; name: string };
  const group = (name: Choice["group"], names: readonly string[]) => ({
    key: name,
    item: { group: name, name },
    children: names.map((n) => ({ key: `${name}:${n}`, item: { group: name, name: n } })),
  });
  const scopeChoices = useCollection<Choice>({
    nodes: useMemo(
      () => [
        group("Categories", categories),
        group(
          "Families",
          catalog.map((f) => f.familyName),
        ),
      ],
      [categories, catalog],
    ),
    text: (c) => c.name,
    mode: "fuzzy",
    refused: () => scopeCell.refusal,
    onPick: (key) => {
      const [kind, ...rest] = key.split(":");
      const name = rest.join(":");
      setScoping(true);
      void scopeCell
        .stage(
          kind === "Categories"
            ? { ...filter, categoryNames: [name], familyNames: [] }
            : { ...filter, categoryNames: [...filter.categoryNames], familyNames: [name] },
          { label: "Choose families" },
        )
        .then((r) => r && setFailure(r.message))
        .catch((e) => setFailure(e instanceof Error ? e.message : String(e)))
        .finally(() => setScoping(false));
    },
  });
  const scopeWords = [...filter.categoryNames, ...filter.familyNames].join(", ") || "all loaded";

  const stagedTargets = parametersWork.doc?.targets ?? {};
  const scopedStagedKeys = Object.entries(stagedTargets).flatMap(([k, e]) =>
    e.edit && e.target.scope === "type" && visibleUids.has(e.target.stableTargetId) ? [k] : [],
  );
  const hasFoundryWork = Boolean(work.doc?.patch.edit);
  const paramWords = useMemo(
    () =>
      cellWords(PARAMETER_VALUES_ROUTE, (id) => {
        const t = typeByUid.get(id);
        return t ? `${t.familyName} · ${t.typeName}` : null;
      }),
    [typeByUid],
  );
  const valueDisplay = paramWords.kind(["targets", ""]).display;
  const showStaged = (v: unknown, du?: LoadedFamilyCell["displayUnit"]) =>
    v &&
    typeof v === "object" &&
    "value" in v &&
    "unit" in v &&
    du &&
    du.typeId === v.unit &&
    (du.symbol || du.label)
      ? `${String(v.value)} ${du.symbol || du.label}`
      : valueDisplay(v);
  const rowLock = (type: TypeRow, param: ParamColumn): string | null => {
    const scope = type.scopes[param.key];
    const cell = type.cells[param.key];
    const st = type.storageTypes[param.key];
    if (readOnly || data?.editRefusal) return readOnly ?? data?.editRefusal ?? null;
    if (parametersWork.doc === undefined) return "Reading Parameter Values Work…";
    if (!scope || scope === "Unresolved") return "Parameter absent from this family";
    if (param.isInstance || scope === "ProjectBindingOnly")
      return "Edit instance or project-bound values in Sheet";
    if (type.formulas[param.key] === "Present") return "Driven by a formula inside the family";
    if (!type.typeUniqueId || !cell) return "Read these families again to load type identity";
    if (cell.isReadOnly) return "Parameter is read-only in Revit";
    if (st === "ElementId" || !st || st === "None") return "Parameter cannot be edited by text";
    return cell.displayUnit?.refusal ?? null;
  };

  const columns = useMemo<readonly GridColumn<PivotRow>[]>(
    () => [
      { key: "parameter", label: "parameter", width: 260, pinned: true, editable: false },
      ...rows.map((t) => ({
        key: t.key,
        label: `${t.familyName} · ${t.typeName}`,
        width: 132,
        head: (
          <span
            {...mention(subjectCode({ keyKind: "name", key: [t.familyName, t.typeName] }))}
            data-hint={`${t.familyName} · ${t.typeName} · ${t.placedInstanceCount} placed`}
            className="truncate"
          >
            {t.typeName}
            {t.placedInstanceCount > 0 ? ` (${t.placedInstanceCount})` : ""}
          </span>
        ),
      })),
    ],
    [rows, mention],
  );
  const bands = useMemo<readonly GridBand[]>(() => {
    let from = 1;
    return pivotFamilies.flatMap((f): GridBand[] => {
      const count = rows.filter((r) => r.familyUniqueId === f.familyUniqueId).length;
      from += count;
      return count
        ? [
            {
              key: f.familyUniqueId,
              from: from - count,
              to: from - 1,
              node: (
                <span
                  tabIndex={0}
                  data-hint={`${f.name} · ${f.placed} placed`}
                  {...revitFamily(f)}
                  className="caps"
                >
                  {f.name}
                </span>
              ),
            },
          ]
        : [];
    });
  }, [pivotFamilies, rows]);

  const cellOf = (row: PivotRow, column: GridColumn<PivotRow>): GridCellData => {
    const type = typeAt.get(column.key);
    const param = paramByKey.get(row.key);
    if (!type || !param)
      return {
        value: row.name,
        hint: `${row.kind} · ${row.families} families · ${row.filled}/${row.present} filled`,
        editable: false,
      };
    const scope = type.scopes[row.key];
    if (!scope || scope === "Unresolved")
      return { value: "∅", hint: "parameter absent from this type", editable: false };
    const cell = type.cells[row.key];
    const staged =
      !param.isInstance && type.typeUniqueId && cell
        ? stagedTargets[canonicalTargetKey(canonicalOf(type, cell))]?.edit
        : undefined;
    const lock = rowLock(type, param);
    const value = staged
      ? staged.delete || staged.value === undefined
        ? ""
        : showStaged(
            staged.value,
            cell?.displayUnit ?? type.displayUnits?.[row.key] ?? param.displayUnit,
          )
      : (cell?.displayValue ?? type.values[row.key] ?? "");
    const yesNo = type.yesNos?.[row.key] ?? param.yesNo;
    return {
      value,
      stagedBy: staged ? (staged.by ?? "human") : undefined,
      editable: !lock,
      lockReason: lock ?? undefined,
      hint: staged
        ? `${staged.delete ? "Cleared" : "Staged"} by ${authorLabel[staged.by ?? "human"]}`
        : (lock ?? `${type.familyName} · ${type.typeName} (${type.placedInstanceCount} placed)`),
      pick:
        yesNo && !lock
          ? (choose) => (
              <Choices label={`${param.name} (Yes/No)`} choices={YES_NO} choose={choose} />
            )
          : undefined,
    };
  };

  const commit = async (edits: readonly GridCellEdit[]) => {
    const refused: Omit<GridRefusal, "id">[] = [];
    const sent: { readonly edit: GridCellEdit; readonly write: CellWrite }[] = [];
    for (const edit of edits) {
      const type = typeAt.get(edit.columnKey);
      const param = paramByKey.get(edit.rowId);
      if (!type || !param) continue;
      const lock = edit.locked ? (edit.lockReason ?? rowLock(type, param)) : rowLock(type, param);
      if (lock) {
        refused.push({
          rowId: edit.rowId,
          columnKey: edit.columnKey,
          text: edit.value,
          reason: lock,
        });
        continue;
      }
      const cell = type.cells[edit.rowId]!;
      const targetRef = { at: "parameter" as const, canonical: canonicalOf(type, cell) };
      const observed = observedOf(documentKey, type, param, cell);
      sent.push({
        edit,
        write:
          edit.intent === "drop-draft"
            ? { target: targetRef, drop: true }
            : edit.intent === "clear"
              ? { target: targetRef, observed, clear: true }
              : { target: targetRef, observed, text: edit.value },
      });
    }
    if (refused.length) {
      const next = gridRefusalOf(refused);
      setRefusal(next);
      if (next) setFailure(next.reason);
      return;
    }
    if (!sent.length) return;
    const first = sent[0]!;
    const label =
      sent.length === 1
        ? `${typeAt.get(first.edit.columnKey)!.familyName} / ${typeAt.get(first.edit.columnKey)!.typeName} / ${paramByKey.get(first.edit.rowId)!.name}`
        : `Edit ${sent.length} family type cells`;
    setRefusal(gridRefusalOf(await stageGridEdits(parametersWork, sent, label, s.onWorkOutcome)));
  };

  const landed = useMemo(() => {
    if (!page.focus) return null;
    try {
      const a = familyCellAddress(page.focus);
      const row = pivotRows.find((r) => r.name === a.parameter);
      const type = rows.find((r) => r.familyName === a.familyName && r.typeName === a.typeName);
      return row && type ? { rowId: row.key, columnKey: type.key } : null;
    } catch {
      return null;
    }
  }, [page.focus, pivotRows, rows]);

  const runFamilyCmd = async (
    cmd: typeof readCmd,
    key: "families.read" | "families.cancel-read",
  ) => {
    if (!target) return setFailure("Open a Revit project document first");
    const activeReadId = data?.activeReadId || page.readId;
    if (key === "families.read" && work.revision === undefined)
      return setFailure("Wait for Families Work before reading");
    if (key === "families.cancel-read" && !activeReadId)
      return setFailure("No family read is running");
    setFailure(null);
    const readId = key === "families.read" ? crypto.randomUUID() : activeReadId!;
    if (key === "families.read") void patch({ readId });
    const out = await cmd.run(
      handle(key),
      target,
      key === "families.read"
        ? { work: { key: work.key, revision: work.revision }, readId }
        : { readId },
    );
    if (out.kind === "failed") setFailure(out.error);
  };

  const putBack = target && !readOnly && (
    <PutBack<WrittenCell>
      key="put-back"
      empty="This computer has no written parameter values to put back."
      reach={({ wrote }) =>
        wrote.scope === "type" ? "On the type: changes every placed instance of this type." : null
      }
      list={async () => {
        const out = await putBackCmd.run(handle("sheet.written"), target);
        if (out.kind !== "done")
          throw Error(out.kind === "failed" ? out.error : "This tab stopped waiting");
        return (out.result as { values?: Written<WrittenCell>[] }).values ?? [];
      }}
      putBack={async ({ receipt, value }): Promise<Outcome> => {
        const { uniqueId, parameterId } = value.wrote;
        const patches = cellPatches([], "putBack", (parametersWork.doc?.putBack ?? {}) as never, {
          kind: "set",
          rung: { value: { values: [{ receipt, uniqueId, parameterId }] } },
        });
        const staged = await parametersWork.apply(patches, { label: "Put back" });
        if (!staged.ok) return { kind: "error", text: staged.error };
        const planned = await putBackCmd.plan(handle("sheet.put-back"), target, {
          work: { key: parametersWork.key, revision: staged.revision },
        });
        const out = planned.kind === "done" ? await putBackCmd.apply() : planned;
        if (out.kind !== "done")
          return out.kind === "failed"
            ? { kind: "error", text: out.error }
            : { kind: "advisory", text: "Still running. Open this list again to check." };
        const ans = (
          out.result as
            | {
                values?: {
                  putBack: boolean;
                  reason?: string | null;
                  current?: WrittenCell["wrote"] | null;
                }[];
              }
            | undefined
        )?.values?.[0];
        return ans
          ? { kind: ans.putBack ? "ok" : "refused", text: putBackWords(value, ans) }
          : { kind: "ok", text: "Put back." };
      }}
    />
  );

  const presentPreview = (raw: unknown) => {
    const {
      writes = [],
      before = [],
      types,
    } = raw as {
      writes?: readonly {
        uniqueId: string;
        parameter: string;
        value: unknown;
        unit?: string;
        clear?: true;
      }[];
      before?: readonly WrittenCell["was"][];
      types?:
        | readonly {
            uniqueId: string;
            name: string;
            affectedCount?: number | null;
            uncounted?: string | null;
          }[]
        | null;
    };
    const writeRows = writes.map((w, i) => {
      const cur = before[i];
      const t = typeByUid.get(w.uniqueId);
      const name = t
        ? `${t.familyName} / ${t.typeName} / ${w.parameter}`
        : `${cur?.elementLabel ?? w.uniqueId} / ${w.parameter}`;
      const to = w.clear
        ? "blank"
        : w.unit
          ? showStaged({ value: String(w.value), unit: w.unit }, cur?.displayUnit)
          : orBlank(String(w.value));
      return `${name}: ${cur?.displayValue ?? cur?.rawValue ?? "unset"} to ${to}`;
    });
    const reachRows = (types ?? []).map((r) => {
      const n = writes.filter((w) => w.uniqueId === r.uniqueId).length;
      const ws = n === 1 ? "1 write" : `${n} writes`;
      return r.affectedCount == null
        ? `${ws} on ${r.name}: affected instances unknown (${r.uncounted ?? "uncounted"})`
        : `${ws} affecting ${r.affectedCount} ${r.affectedCount === 1 ? "placed instance" : "placed instances"} (${r.name})`;
    });
    return {
      sentence: "Review loaded family type parameter changes",
      rows: [...writeRows, ...reachRows],
    };
  };

  const foundryRows = () => {
    const patch = work.doc?.patch.edit?.value;
    if (!patch) return [];
    return [
      "pod" in patch && patch.pod ? `Patch ${patch.pod}:${patch.path}` : `Patch ${patch.path}`,
    ];
  };

  const writeRefusal = s.writeRefusal;
  const status = s.statusOf(core, "Loading Families…");
  return {
    ...useDisplayedRead(core),
    status: {
      ...status,
      says: status.says ?? (core.status === "loading" ? "Refreshing Families…" : null),
    },
    verbs: [
      <ReviewedCommandButton
        key="write-parameters"
        name="--pe.families.write"
        command={handle("sheet.apply")}
        label="Write to Revit"
        target={target}
        work={parametersWork}
        refusal={
          writeRefusal ?? (!scopedStagedKeys.length ? "Stage a type parameter edit first" : null)
        }
        prepare={async () => ({ targets: scopedStagedKeys }) as Record<string, unknown>}
        present={presentPreview}
      />,
      ...(putBack ? [putBack] : []),
    ],
    panes: (
      <Pane
        id="families"
        title="Families"
        help="Audit and edit loaded family type parameters directly in Revit, or apply a staged Foundry patch"
        scroll="clip"
        body="flush"
        ground="artifact"
        busy={core.status === "loading"}
        actions={
          <>
            <Menu
              of={scopeChoices}
              label="Family scope choices"
              search
              row={(c) => ({ title: c.name })}
              trigger={(t) => (
                <Button {...t} label="Family scope" hint={scopeCell.refusal ?? undefined}>
                  scope: {scopeWords}
                </Button>
              )}
            />
            <Button
              label="Read families"
              busy={readCmd.pending}
              refusal={writeRefusal ?? (scoping ? "Saving the family scope" : null)}
              onPress={() => void runFamilyCmd(readCmd, "families.read")}
            />
            <Button
              label="Stop family read"
              busy={stopCmd.pending}
              refusal={writeRefusal}
              onPress={() => void runFamilyCmd(stopCmd, "families.cancel-read")}
            >
              Stop
            </Button>
            {hasFoundryWork && (
              <ReviewedCommandButton
                name="--pe.families.apply"
                command={handle("families.apply")}
                label="Apply families"
                target={target}
                work={work}
                refusal={writeRefusal}
                present={() => ({
                  sentence: "Review family parameter changes",
                  rows: foundryRows(),
                })}
              />
            )}
          </>
        }
      >
        {shown?.progress && shown.progress.state !== "complete" ? (
          <OutcomeLine
            kind={shown.progress.state === "failed" ? "error" : "advisory"}
            text={[
              "Family read",
              shown.progress.phase,
              shown.progress.total ? `${shown.progress.completed}/${shown.progress.total}` : null,
              shown.progress.message,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        ) : null}
        {(data?.outcomes ?? []).map((o) => (
          <OutcomeLine key={o.id} kind={o.kind} text={o.message} />
        ))}
        <ReviewList
          work={parametersWork}
          words={paramWords}
          current={(path) => {
            const entry = typeof path[1] === "string" ? stagedTargets[path[1]] : undefined;
            return entry?.observed?.displayValue ?? entry?.observed?.rawValue;
          }}
          readOnly={readOnly}
          onOutcome={s.onWorkOutcome}
        />
        <div className="flex min-h-0 flex-1 flex-col" data-revit-scope="null">
          <Grid
            ariaLabel="parameters × family types"
            className="min-h-0 flex-1"
            headerHeight={26}
            columns={columns}
            bands={bands}
            rows={pivotRows}
            getRowId={(row) => row.key}
            getCell={cellOf}
            onCommit={commit}
            onUndo={() => void press("--pe.work.undo", "human")}
            onRefusal={(next) => {
              setRefusal(next);
              setFailure(next.reason);
            }}
            refusal={refusal}
            landed={landed}
            rowAttrs={(row) => ({ "data-subject": row.key })}
            empty={
              <Empty
                story="scope"
                exit="Choose a scope and press Read families to load editable family types"
              >
                No family types loaded yet
              </Empty>
            }
          />
        </div>
      </Pane>
    ),
  };
}
