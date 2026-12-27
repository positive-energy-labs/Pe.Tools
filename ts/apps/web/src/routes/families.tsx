import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { familiesRouteState, familyCellAddress } from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import {
  view as viewContract,
  type PivotRow,
  type PivotFamily,
  type LoadedFamilyCell,
  type ParamColumn,
  type TypeRow,
} from "@pe/host-contracts/agent/reads/families";
import { subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { Grid, type GridBand, type GridColumn } from "@pe/ui/grid";
import { Menu, useCollection } from "@pe/ui/list";
import { Pane } from "@pe/ui/pane";
import { Button, Empty, OutcomeLine, press } from "@pe/ui/write";
import { useMention } from "@pe/web-kernel/attention";
import { revitFamily } from "@pe/web-kernel/revit/element-target";

import { ReviewedCommandButton } from "#/work/command-button";
import { parameterValuesWorkSpec, useParameterWork } from "#/work/parameter-work";
import { Choices } from "#/work/sheet";
import { useCommand } from "#/work/use-command";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const view = hostRead(viewContract);
type FamiliesViewData = z.output<typeof view.output>["value"];
const YES_NO = [
  { key: "Yes", label: "Yes", value: "Yes" },
  { key: "No", label: "No", value: "No" },
] as const;
const familyHead = (f: PivotFamily) => (
  <span
    tabIndex={0}
    data-hint={`${f.name} · ${f.placed} placed`}
    {...revitFamily(f)}
    className="caps"
  >
    {f.name}
  </span>
);
const familiesWorks = {
  parameters: parameterValuesWorkSpec("Restore recorded Parameter Values Work"),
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

function useFamiliesScreen(
  s: WorkSurface<"families", typeof familiesRouteState.schema, typeof familiesWorks>,
): WorkView {
  const { work, say: setFailure } = s;
  const parametersWork = s.works.parameters;
  const { page, patch, document: documentKey, target } = s.place;
  const mention = useMention();
  const [scoping, setScoping] = useState(false);
  const core = useRead<FamiliesViewData>(view, target ? {} : null, { target });
  const readCmd = useCommand();
  const stopCmd = useCommand();

  const data = core.data;
  const shown = data?.observation;
  const { rows, typeAt, typeByUid, paramByKey } = useMemo(() => {
    const joined: TypeRow[] = data
      ? data.rows.map((r) => ({ ...data.facts[r.familyId]!, ...r }))
      : [];
    return {
      rows: joined,
      typeAt: new Map(joined.map((r) => [r.key, r])),
      typeByUid: new Map(joined.filter((r) => r.typeUniqueId).map((r) => [r.typeUniqueId, r])),
      paramByKey: new Map<string, ParamColumn>((data?.params ?? []).map((p) => [p.key, p])),
    };
  }, [data]);
  const pivotRows: readonly PivotRow[] = data?.pivotRows ?? [];

  const filter = work.doc?.scope.edit?.value ?? {
    categoryNames: [],
    familyNames: [],
    placementScope: "AllLoaded" as const,
  };
  const scopeCell = s.cellAt(["scope"]);
  const scopeChoices = useCollection<{ group: "Categories" | "Families"; name: string }>({
    nodes: useMemo(() => {
      const group = (name: "Categories" | "Families", names: readonly string[]) => ({
        key: name,
        item: { group: name, name },
        children: names.map((n) => ({ key: `${name}:${n}`, item: { group: name, name: n } })),
      });
      return [
        group("Categories", data?.categories ?? []),
        group(
          "Families",
          (data?.catalog.families ?? []).map((f) => f.familyName),
        ),
      ];
    }, [data?.categories, data?.catalog.families]),
    text: (c) => c.name,
    mode: "fuzzy",
    refused: () => scopeCell.refusal,
    onPick: (key) => {
      const [kind, ...rest] = key.split(":");
      const name = rest.join(":");
      setScoping(true);
      const next =
        kind === "Categories"
          ? { ...filter, categoryNames: [name], familyNames: [] }
          : { ...filter, categoryNames: [...filter.categoryNames], familyNames: [name] };
      void scopeCell
        .stage(next, { label: "Choose families" })
        .then((r) => r && setFailure(r.message))
        .catch((e) => setFailure(e instanceof Error ? e.message : String(e)))
        .finally(() => setScoping(false));
    },
  });
  const scopeWords = [...filter.categoryNames, ...filter.familyNames].join(", ") || "all loaded";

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
    const types = Map.groupBy(rows, (r) => r.familyUniqueId);
    const bands: GridBand[] = [];
    let from = 1;
    for (const f of data?.pivotFamilies ?? []) {
      const key = f.familyUniqueId;
      const count = types.get(key)?.length;
      if (!count) continue;
      bands.push({ key, from, to: from + count - 1, node: familyHead(f) });
      from += count;
    }
    return bands;
  }, [data, rows]);

  const table = useParameterWork<PivotRow>(
    parametersWork,
    s,
    {
      rows: pivotRows,
      columns,
      getRowId: (r) => r.key,
      nameOf: (id) => {
        const t = typeByUid.get(id);
        return t ? `${t.familyName} / ${t.typeName}` : null;
      },
      bind: (row, column) => {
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
          return { value: "∅", lockReason: "Parameter absent from this type" };
        const cell: LoadedFamilyCell | undefined = type.cells[row.key];
        const storageType = type.storageTypes[row.key];
        const value = cell?.displayValue ?? type.values[row.key] ?? "";
        if (cell?.scope === "instance")
          return { value, lockReason: "Edit instance values in Sheet" };
        if (!cell || !type.typeUniqueId)
          return { value, lockReason: "Read these families again to load type identity" };
        if (!storageType || storageType === "None" || storageType === "ElementId")
          return { value, lockReason: "Parameter cannot be edited by text" };
        const lock =
          data?.editRefusal ??
          (!parametersWork.doc
            ? "Reading Parameter Values Work…"
            : type.formulas[row.key] === "Present"
              ? "Driven by a formula inside the family"
              : undefined);
        const yesNo = type.yesNos?.[row.key] ?? param.yesNo;
        return {
          value,
          observed: {
            ...cell,
            storageType,
            documentKey,
            elementId: type.typeId,
            uniqueId: type.typeUniqueId,
            parameterName: param.name,
            elementLabel: `${type.familyName} ${type.typeName}`,
            displayUnit: cell.displayUnit ?? type.displayUnits?.[row.key] ?? param.displayUnit,
          },
          lockReason: lock,
          label: `${type.familyName} / ${type.typeName} / ${param.name}`,
          hint: `${type.familyName} · ${type.typeName} (${type.placedInstanceCount} placed)`,
          pick:
            yesNo && !lock
              ? (choose) => (
                  <Choices label={`${param.name} (Yes/No)`} choices={YES_NO} choose={choose} />
                )
              : undefined,
        };
      },
    },
    "--pe.families.write",
  );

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
    const isRead = key === "families.read";
    if (isRead && work.revision === undefined)
      return setFailure("Wait for Families Work before reading");
    if (!isRead && !activeReadId) return setFailure("No family read is running");
    setFailure(null);
    const readId = isRead ? crypto.randomUUID() : activeReadId!;
    if (isRead) void patch({ readId });
    const input = isRead
      ? { work: { key: work.key, revision: work.revision }, readId }
      : { readId };
    const out = await cmd.run(handle(key), target, input);
    if (out.kind === "failed") setFailure(out.error);
  };

  const patchVal = work.doc?.patch.edit?.value;
  const writeRefusal = s.writeRefusal;
  const status = s.statusOf(core, "Loading Families…");
  return {
    ...useDisplayedRead(core),
    status: {
      ...status,
      says: status.says ?? (core.status === "loading" ? "Refreshing Families…" : null),
    },
    verbs: table.verbs,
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
            {patchVal && (
              <ReviewedCommandButton
                name="--pe.families.apply"
                command={handle("families.apply")}
                label="Apply families"
                target={target}
                work={work}
                refusal={writeRefusal}
                present={() => ({
                  sentence: "Review family parameter changes",
                  rows: [
                    `Patch ${"pod" in patchVal && patchVal.pod ? patchVal.pod + ":" : ""}${patchVal.path}`,
                  ],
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
        {table.review}
        <div className="flex min-h-0 flex-1 flex-col" data-revit-scope="null">
          <Grid
            ariaLabel="parameters × family types"
            className="min-h-0 flex-1"
            headerHeight={26}
            {...table.grid}
            bands={bands}
            onUndo={() => void press("--pe.work.undo", "human")}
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
