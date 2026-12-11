import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  canonicalRouteInput,
  cellPatches,
  type JsonValue,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { product, takeoffsWork } from "@pe/rooms-contract/product";
import { List, Table, useCollection, type Column } from "@pe/ui/list";
import { Pane } from "@pe/ui/pane";
import { Button, Empty, Input, OutcomeLine } from "@pe/ui/write";
import { workCellAt } from "#/work/cell-handle";
import { ReviewedCommandButton } from "#/work/command-button";
import { HistoryBoundary, RecordedPoints } from "#/work/history-rail";
import { useHostRead } from "#/work/host-read";
import { useRouteSearchParams } from "#/work/search-params";
import { useWorkTimeline } from "#/work/use-timeline";
import { useWork } from "#/work/use-work";
import { WorkRoute } from "#/work/work-route";

const declared = product.routes.takeoffs;
type TakeoffsCoreData = NonNullable<z.output<typeof declared.core.output>["value"]>["data"];
type PlansData = NonNullable<z.output<typeof declared.reads.plans.output>["value"]>["data"];
type CapturesData = NonNullable<z.output<typeof declared.reads.captures.output>["value"]>["data"];
type Row = TakeoffsCoreData["rows"][number];

/** The region table's sortable, searchable columns (list's table sorts only a declared field). */
const REGION_FIELDS = [
  { id: "name", label: "name", of: (row: Row) => row.name },
  { id: "tag", label: "system tag", of: (row: Row) => row.systemTag },
  { id: "view", label: "plan", of: (row: Row) => row.viewName },
  { id: "area", label: "area", of: (row: Row) => String(row.sqft), kind: "number" as const },
];

const replacementSchema = z.object({ owner: z.string(), reason: z.string() }).nullish();
const evidenceSchema = z.object({ regions: replacementSchema, registry: replacementSchema });

function adoptRequest(rows: readonly Row[]) {
  const views = new Map<string, Pick<Row, "elementId" | "uniqueId" | "name" | "systemTag">[]>();
  for (const row of rows.filter((row) => row.checked))
    views.set(row.view, [
      ...(views.get(row.view) ?? []),
      {
        elementId: row.elementId,
        uniqueId: row.uniqueId,
        name: row.name,
        systemTag: row.systemTag,
      },
    ]);
  return views.size ? { views: [...views].map(([view, items]) => ({ view, items })) } : null;
}

function parseViewsParam(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    /* csv fallback */
  }
  return raw.split(",").filter(Boolean);
}

export const Route = createFileRoute("/takeoffs")({
  component: TakeoffsRoute,
});

export function TakeoffsRoute() {
  const nav = useRouteSearchParams("/takeoffs");
  return (
    <HistoryBoundary address={nav.historyAddress}>
      {(snapshot) => <TakeoffsScreen {...nav} recorded={snapshot} />}
    </HistoryBoundary>
  );
}

function TakeoffsScreen({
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
  const views = useMemo(() => parseViewsParam(params.get("views")), [params]);
  const capture = params.get("capture") ?? "";
  const [notice, setNotice] = useState<string | null>(null);

  const work = useWork(workBinding, { route: "takeoffs", schema: takeoffsWork.schema });
  const watchWorks = useMemo(() => (work.key ? [work.key] : []), [work.key]);
  const readOnly = recorded ? "Recorded snapshot is read-only" : null;

  const core = useHostRead<TakeoffsCoreData>(declared.core, target || fixture ? { views } : null, {
    target,
    fixture,
    watchWorks,
  });
  const plans = useHostRead<PlansData>(declared.reads.plans, target || fixture ? {} : null, {
    target,
    fixture,
    watchWorks,
  });
  const captures = useHostRead<CapturesData>(
    declared.reads.captures,
    target || fixture ? { capture } : null,
    { target, fixture, watchWorks },
  );
  const timeline = useWorkTimeline({
    works: watchWorks,
    document: documentKey,
    route: "takeoffs",
    work,
    readOnly: Boolean(recorded),
  });

  const rows = core.value?.rows ?? [];
  const unreadable = core.value?.unreadable ?? [];
  const levels = plans.value?.levels ?? [];
  const archive = captures.value;

  const choose = (row: Row, patch: Partial<Pick<Row, "checked" | "name" | "systemTag">>) =>
    void workCellAt(work, ["adopt", row.key], {
      readOnly,
      onOutcome: (outcome) => setNotice(outcome.ok ? null : outcome.error),
    }).stage(
      { checked: row.checked, name: row.name, systemTag: row.systemTag, ...patch },
      { label: "Edit adoption choice" },
    );

  const onRestoreRecorded = async (snap: import("#/work/history").HistorySnapshot) => {
    const saved = snap.work.find((entry) => entry.handle.key.route === "takeoffs");
    if (!saved) return;
    const parsed = takeoffsWork.schema.safeParse(saved.doc);
    if (!parsed.success) return;
    const patches: RouteStatePatch[] = Object.entries(parsed.data).map(([key, value]) => ({
      path: [key],
      value: value as JsonValue,
    }));
    const outcome = await work.restore(patches, { label: "Restore recorded Takeoffs Work" });
    if (!outcome.ok) setNotice(outcome.error);
  };

  const regions = useCollection({
    nodes: useMemo(() => rows.map((item) => ({ key: item.key, item })), [rows]),
    text: (row) => `${row.name} ${row.systemTag} ${row.viewName}`,
    fields: REGION_FIELDS,
    onPick: () => {},
  });
  const columns: readonly Column<Row>[] = [
    {
      field: "pick",
      width: "2rem",
      cell: (row) => (
        <input
          type="checkbox"
          aria-label={`Select ${row.name} in ${row.viewName}`}
          checked={row.checked}
          onChange={(event) => choose(row, { checked: event.target.checked })}
        />
      ),
    },
    {
      field: "name",
      cell: (row) => (
        <Input
          aria-label={`Name of ${row.name}`}
          key={row.name}
          defaultValue={row.name}
          onBlur={(event) =>
            event.target.value !== row.name && choose(row, { name: event.target.value })
          }
        />
      ),
    },
    {
      field: "tag",
      cell: (row) => (
        <Input
          aria-label={`System tag of ${row.name}`}
          key={`tag:${row.systemTag}`}
          defaultValue={row.systemTag}
          placeholder="System tag"
          onBlur={(event) =>
            event.target.value !== row.systemTag && choose(row, { systemTag: event.target.value })
          }
        />
      ),
    },
    { field: "view", cell: (row) => row.viewName },
    { field: "area", width: "6rem", cell: (row) => `${Math.round(row.sqft)} sf` },
    {
      field: "state",
      cell: (row) =>
        [row.adopted && "adopted", row.unreadable && `can't read: ${row.unreadable}`]
          .filter(Boolean)
          .join(" · "),
    },
  ];

  return (
    <WorkRoute
      route="takeoffs"
      documentKey={documentKey}
      revision={work.revision}
      status={{
        says:
          notice ??
          work.error ??
          core.error ??
          (core.loading && !core.value ? "Loading View adoption…" : null),
        blocked: Boolean(notice || work.error || core.error),
        detail: notice ?? work.error ?? core.error ?? null,
        readiness:
          work.error || core.error ? "blocked" : work.loading || core.loading ? "pending" : "ready",
      }}
      timeline={timeline.owner}
      recorded={
        <RecordedPoints
          document={documentKey}
          route="takeoffs"
          address={historyAddress}
          snapshot={recorded}
          compare={compare}
          onRestore={recorded ? onRestoreRecorded : undefined}
        />
      }
    >
      <Pane
        id="takeoffs"
        title="View adoption"
        help="Choose plans and stage designer region names and system tags"
        scroll="auto"
        busy={core.loading}
      >
        {/* The plans and regions draw once their first reads answer, so arriving rows move nothing. */}
        {core.reading.state === "reading" || plans.reading.state === "reading" ? null : (
          <section aria-label="Adopt zoning regions" className="flex flex-col gap-2">
            {unreadable.map((row, index) => (
              <OutcomeLine
                key={index}
                kind="refused"
                text={`Unreadable record · ${row.parameter}: ${row.reason}`}
              />
            ))}
            {plans.error ? (
              <OutcomeLine kind="refused" text={`Plans unavailable · ${plans.error}`} />
            ) : null}
            <fieldset>
              <legend>Plans</legend>
              {levels.flatMap((level) =>
                level.views.map((plan) => (
                  <label key={plan.view} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={views.includes(plan.view)}
                      onChange={(event) => {
                        const next = event.target.checked
                          ? [...views, plan.view]
                          : views.filter((v) => v !== plan.view);
                        setParams({ views: next.length ? JSON.stringify(next) : null });
                      }}
                    />
                    {level.name} · {plan.name} · {plan.type}
                  </label>
                )),
              )}
            </fieldset>
            {/* The named button goes last: its outcome slot takes the row's rest. */}
            <div className="flex items-center gap-2">
              <Button
                label="refresh"
                onPress={() => {
                  core.refresh();
                  plans.refresh();
                  captures.refresh();
                }}
              />
              <ReviewedCommandButton
                name="--pe.takeoffs.adopt"
                command={handle("takeoffs.adopt")}
                label="adopt"
                target={target}
                work={work}
                refusal={
                  readOnly ?? (rows.some((row) => row.checked) ? null : "Select regions to adopt")
                }
                prepare={async () => {
                  const request = adoptRequest(rows);
                  if (!request) throw Error("Select regions to adopt");
                  const existing = work.doc?.writeIntent?.["takeoffs.adopt"]?.edit?.value;
                  if (canonicalRouteInput(existing) === canonicalRouteInput(request)) return {};
                  const patches = cellPatches(
                    ["writeIntent"],
                    "takeoffs.adopt",
                    (work.doc?.writeIntent?.["takeoffs.adopt"] ?? {}) as never,
                    { kind: "set", rung: { value: request as JsonValue } },
                  );
                  const outcome = await work.apply(patches, { label: "Prepare adopt" });
                  if (!outcome.ok) {
                    setNotice(outcome.error);
                    throw Error(outcome.error);
                  }
                  return { work: { key: work.key, revision: outcome.revision } };
                }}
                present={(preview) => {
                  const records = evidenceSchema.safeParse(preview.evidence).data;
                  const intent = product.commands["takeoffs.adopt"].authoredInput.safeParse(
                    preview.authoredIntent,
                  );
                  return {
                    sentence:
                      "Record these zoning regions and update their entries in the system registry.",
                    rows: [
                      ...(intent.success
                        ? intent.data.views.flatMap(({ items }) =>
                            items.map(
                              (item) =>
                                `${item.name} (${item.uniqueId})${item.systemTag ? ` ${item.systemTag}` : ""}`,
                            ),
                          )
                        : []),
                      ...Object.values(records ?? {}).flatMap((record) =>
                        record ? [`Replacement needed for ${record.owner}: ${record.reason}`] : [],
                      ),
                    ],
                  };
                }}
                onDone={() => {
                  core.refresh();
                  captures.refresh();
                }}
              />
            </div>
            <Table
              of={regions}
              label="Regions on the chosen plans"
              columns={columns}
              search={{ label: "Search regions", placeholder: "name, tag or plan" }}
              empty={
                <Empty story="scope" exit="Choose plans that hold designer-drawn regions">
                  No regions on the chosen plans
                </Empty>
              }
            />
            <fieldset>
              <legend>Saved captures</legend>
              <select
                aria-label="Saved capture"
                value={capture}
                onChange={(event) => setParams({ capture: event.target.value || null })}
              >
                <option value="">Live document</option>
                {archive?.captures.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.title || row.id} · {row.capturedAt}
                  </option>
                ))}
              </select>
              {archive?.saved ? <SavedZones zones={archive.saved.snapshot.world.zones} /> : null}
            </fieldset>
          </section>
        )}
      </Pane>
    </WorkRoute>
  );
}

function SavedZones({
  zones,
}: {
  zones: readonly {
    name: string;
    stage: string;
    zone: { guid: string; declaredSqft: number; lane: { label: string } };
  }[];
}) {
  const of = useCollection({
    nodes: zones.map((item) => ({ key: item.zone.guid, item })),
    text: (row) => row.name,
    onPick: () => {},
  });
  return (
    <List
      of={of}
      label="Saved takeoff zones"
      empty={
        <Empty story="scope" exit="Open the live document">
          No adopted zones in this saved takeoff
        </Empty>
      }
      row={(row) => ({
        title: row.name,
        meta: `${row.zone.lane.label} · ${row.zone.declaredSqft} sf · ${row.stage}`,
      })}
    />
  );
}
