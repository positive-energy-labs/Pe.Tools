import { useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  cellPatches,
  familiesRouteState,
  familyCellAddress,
  familyCellKey,
  showFamilyCell,
  type JsonValue,
  type RouteStatePatch,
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
import { view as viewContract } from "#/families/contract";
import { workCellAt } from "#/work/cell-handle";
import { ReviewedCommandButton } from "#/work/command-button";
import { HistoryBoundary, RecordedPoints } from "#/work/history-rail";
import { useHostRead } from "#/work/host-read";
import { useRouteSearchParams } from "#/work/search-params";
import { useCommand } from "#/work/use-command";
import { useWorkTimeline } from "#/work/use-timeline";
import { useWork } from "#/work/use-work";
import { WorkRoute } from "#/work/work-route";

const view = hostRead(viewContract);
type FamiliesViewData = NonNullable<z.output<typeof view.output>["value"]>["data"];

export const Route = createFileRoute("/families")({
  component: FamiliesRoute,
});

export function FamiliesRoute() {
  const nav = useRouteSearchParams("/families");
  return (
    <HistoryBoundary address={nav.historyAddress}>
      {(snapshot) => <FamiliesScreen {...nav} recorded={snapshot} />}
    </HistoryBoundary>
  );
}

function FamiliesScreen({
  params,
  setParams,
  historyAddress,
  documentKey,
  target,
  workBinding,
  fixture,
  compare,
  recorded,
}: ReturnType<typeof useRouteSearchParams> & {
  recorded?: import("#/work/history").HistorySnapshot;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  const [scoping, setScoping] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  const work = useWork(workBinding, { route: "families", schema: familiesRouteState.schema });
  const watchWorks = useMemo(() => (work.key ? [work.key] : []), [work.key]);
  const readOnly = recorded ? "Recorded snapshot is read-only" : null;

  const core = useHostRead<FamiliesViewData>(view, target || fixture ? {} : null, {
    target,
    fixture,
    watchWorks,
  });
  const timeline = useWorkTimeline({
    works: watchWorks,
    document: documentKey,
    route: "families",
    work,
    readOnly: Boolean(recorded),
  });
  const readCmd = useCommand();
  const stopCmd = useCommand();

  const data = core.value;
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
  const scopeCell = workCellAt(work, ["scope"], {
    readOnly,
    onOutcome: (outcome) => setFailure(outcome.ok ? null : outcome.error),
  });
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

  const focusParam = params.get("focus") ?? "";
  let landed: { row: number; col: number; n: number } | null = null;
  if (focusParam) {
    try {
      const address = familyCellAddress(focusParam);
      landed = {
        row: pivot.pivotRows.findIndex((r) => r.name === address.parameter),
        col: rows.findIndex(
          (r) => r.familyName === address.familyName && r.typeName === address.typeName,
        ),
        n: 1,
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
    setParams({ readId }, { replace: true });
    const outcome = await readCmd.run(handle("families.read"), target, {
      work: { key: work.key, revision: work.revision },
      readId,
    });
    if (outcome.kind === "failed") setFailure(outcome.error);
    else if (outcome.kind === "held") setFailure(outcome.notice);
    core.refresh();
  };

  const runStop = async () => {
    if (!target) return setFailure("Open a Revit project document first");
    const activeReadId = data?.activeReadId || params.get("readId");
    if (!activeReadId) return setFailure("No family read is running");
    setFailure(null);
    const outcome = await stopCmd.run(handle("families.cancel-read"), target, {
      readId: activeReadId,
    });
    if (outcome.kind === "failed") setFailure(outcome.error);
    else if (outcome.kind === "held") setFailure(outcome.notice);
    core.refresh();
  };

  const onRestoreRecorded = async (snap: import("#/work/history").HistorySnapshot) => {
    const saved = snap.work.find((entry) => entry.handle.key.route === "families");
    if (!saved) return;
    const parsed = familiesRouteState.schema.safeParse(saved.doc);
    if (!parsed.success) return;
    const patches: RouteStatePatch[] = Object.entries(parsed.data).map(([key, value]) => ({
      path: [key],
      value: value as JsonValue,
    }));
    const outcome = await work.restore(patches, { label: "Restore recorded Families Work" });
    if (!outcome.ok) setFailure(outcome.error);
  };

  const statusSays =
    failure ??
    work.error ??
    core.error ??
    (core.loading && !core.value
      ? "Loading Families…"
      : core.loading
        ? "Refreshing Families…"
        : null);

  const refusal = readOnly ?? (target ? null : "Open a Revit project document");
  return (
    <WorkRoute
      route="families"
      documentKey={documentKey}
      revision={work.revision}
      status={{
        says: statusSays,
        blocked: Boolean(failure || work.error || core.error),
        detail: failure ?? work.error ?? core.error ?? null,
        readiness:
          work.error || core.error ? "blocked" : work.loading || core.loading ? "pending" : "ready",
      }}
      timeline={timeline.owner}
      recorded={
        <RecordedPoints
          document={documentKey}
          route="families"
          address={historyAddress}
          snapshot={recorded}
          compare={compare}
          onRestore={recorded ? onRestoreRecorded : undefined}
        />
      }
    >
      <Pane
        id="families"
        title="Families"
        help="Audit family values: choose a scope, read it, stage type values in the grid and apply them"
        scroll="clip"
        body="flush"
        ground="artifact"
        busy={core.loading}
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
              refusal={readOnly ?? (scoping ? "Saving the family scope" : refusal)}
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
              onDone={() => core.refresh()}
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
          scroller={scroller}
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
                (work.doc?.cells[key] ?? {}) as never,
                value
                  ? {
                      kind: "set",
                      rung: { value },
                      baseline: { value: { value: current, storageType: value.storageType } },
                    }
                  : { kind: "clear" },
              );
              const outcome = await work.apply(patches, {
                label: value ? `${label} to ${value.value}` : `Clear ${label}`,
              });
              if (!outcome.ok) {
                setFailure(outcome.error);
                return refuse("not-ready", outcome.error);
              }
              setFailure(null);
              return null;
            },
          }}
        />
      </Pane>
    </WorkRoute>
  );
}
