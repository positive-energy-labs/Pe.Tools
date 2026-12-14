import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cellPatches,
  familiesRouteState,
  familyCellAddress,
  familyCellKey,
  showFamilyCell,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import { Menu, useCollection } from "@pe/ui/list";
import { Pane } from "@pe/ui/pane";
import { Button, OutcomeLine } from "@pe/ui/write";
import { useMeasuredParse } from "#/host/measured-parse";
import { refuse } from "#/route/refusal";
import { joinRows } from "#/families/families-matrix";
import { TypeGrid } from "#/families/pivot-grid";
import { view as viewContract } from "@pe/host-contracts/agent/reads/families";
import { ReviewedCommandButton } from "#/work/command-button";
import { useDisplayedRead, useRead } from "#/work/use-read";
import { useCommand } from "#/work/use-command";
import { WorkRoute, type WorkSurface, type WorkView } from "#/work/work-route";

const view = hostRead(viewContract);
type FamiliesViewData = z.output<typeof view.output>["value"];

export const Route = createFileRoute("/families")({
  component: FamiliesRoute,
});

function FamiliesRoute() {
  return (
    <WorkRoute
      route="families"
      work={{ schema: familiesRouteState.schema, restoreLabel: "Restore recorded Families Work" }}
      screen={useFamiliesScreen}
    />
  );
}

function useFamiliesScreen(s: WorkSurface<"families", typeof familiesRouteState.schema>): WorkView {
  const { work, readOnly, say: setFailure } = s;
  const { page, patch, document: documentKey, target, fixture } = s.place;
  const [scoping, setScoping] = useState(false);

  const core = useRead<FamiliesViewData>(view, target || fixture ? {} : null, {
    target,
    fixture,
  });
  const readCmd = useCommand();
  const stopCmd = useCommand();

  const data = core.data;
  const shown = data?.observation;
  const rows = useMemo(() => (data ? joinRows(data.rows, data.facts) : []), [data]);
  const paramsList = data?.params ?? [];
  const pivot = { pivotRows: data?.pivotRows ?? [], pivotFamilies: data?.pivotFamilies ?? [] };
  const scope = documentKey ? { documentKey } : undefined;
  const parse = useMeasuredParse(shown, scope);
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
        .then((refused) => refused && setFailure(refused.message))
        .catch((error) => setFailure(error instanceof Error ? error.message : String(error)))
        .finally(() => setScoping(false));
    },
  });
  const scopeWords = [...filter.categoryNames, ...filter.familyNames].join(", ") || "all loaded";

  const focusParam = page.focus;
  let landed: { row: number; col: number } | null = null;
  if (focusParam) {
    try {
      const address = familyCellAddress(focusParam);
      landed = {
        row: pivot.pivotRows.findIndex((r) => r.name === address.parameter),
        col: rows.findIndex(
          (r) => r.familyName === address.familyName && r.typeName === address.typeName,
        ),
      };
    } catch {
      landed = null;
    }
  }

  const runRead = async () => {
    if (!target) return setFailure("Open a Revit project document first");
    if (work.revision === undefined) return setFailure("Wait for Families Work before reading");
    setFailure(null);
    const readId = crypto.randomUUID();
    void patch({ readId });
    const outcome = await readCmd.run(handle("families.read"), target, {
      work: { key: work.key, revision: work.revision },
      readId,
    });
    if (outcome.kind === "failed") setFailure(outcome.error);
    else if (outcome.kind === "held") setFailure(outcome.notice);
  };

  const runStop = async () => {
    if (!target) return setFailure("Open a Revit project document first");
    const activeReadId = data?.activeReadId || page.readId;
    if (!activeReadId) return setFailure("No family read is running");
    setFailure(null);
    const outcome = await stopCmd.run(handle("families.cancel-read"), target, {
      readId: activeReadId,
    });
    if (outcome.kind === "failed") setFailure(outcome.error);
    else if (outcome.kind === "held") setFailure(outcome.notice);
  };

  const refusal = s.writeRefusal;
  const status = s.statusOf(core, "Loading Families…");
  const displayed = useDisplayedRead(core);
  return {
    ...displayed,
    status: {
      ...status,
      says: status.says ?? (core.status === "loading" ? "Refreshing Families…" : null),
    },
    panes: (
      <Pane
        id="families"
        title="Families"
        help="Audit family values: choose a scope, read it, stage type values in the grid and apply them"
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
              refusal={refusal ?? (scoping ? "Saving the family scope" : null)}
              onPress={() => void runRead()}
            />
            <Button
              label="Stop family read"
              busy={stopCmd.pending}
              refusal={refusal}
              onPress={() => void runStop()}
            >
              Stop
            </Button>
            <ReviewedCommandButton
              name="--pe.families.apply"
              command={handle("families.apply")}
              label="Apply families"
              target={target}
              work={work}
              refusal={refusal}
              present={() => ({
                sentence: "Review family parameter changes",
                rows: work.doc?.patch.edit
                  ? [
                      "pod" in work.doc.patch.edit.value && work.doc.patch.edit.value.pod
                        ? `Patch ${work.doc.patch.edit.value.pod}:${work.doc.patch.edit.value.path}`
                        : `Patch ${work.doc.patch.edit.value.path}`,
                    ]
                  : Object.entries(work.doc?.cells ?? {}).flatMap(([key, cell]) => {
                      if (!cell.edit) return [];
                      const { familyName, typeName, parameter } = familyCellAddress(key);
                      return [
                        `${familyName} / ${typeName} / ${parameter}: observed value to ${showFamilyCell(cell.edit.value)}`,
                      ];
                    }),
              })}
            />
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
        {(data?.outcomes ?? []).map((outcome) => (
          <OutcomeLine key={outcome.id} kind={outcome.kind} text={outcome.message} />
        ))}
        <TypeGrid
          rows={pivot.pivotRows}
          types={rows}
          families={pivot.pivotFamilies}
          landed={landed}
          edit={{
            cells: work.doc?.cells ?? {},
            params: new Map(paramsList.map((p) => [p.key, p])),
            readOnly: Boolean(readOnly) || work.doc === undefined || !!data?.editRefusal,
            parse,
            propose: async (address, value, current) => {
              if (data?.editRefusal) return refuse("not-ready", data.editRefusal);
              const key = familyCellKey(address);
              const label = `${address.familyName} / ${address.typeName} / ${address.parameter}`;
              const patches = cellPatches(
                ["cells"],
                key,
                work.doc?.cells[key] ?? {},
                value
                  ? {
                      kind: "set",
                      rung: { value },
                      baseline: { value: { value: current, storageType: value.storageType } },
                    }
                  : { kind: "clear" },
              );
              const failure = await s.patchWork(patches, {
                label: value ? `${label} to ${value.value}` : `Clear ${label}`,
              });
              return failure && refuse("not-ready", failure.message);
            },
          }}
        />
      </Pane>
    ),
  };
}
