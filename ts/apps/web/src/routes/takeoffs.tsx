import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  canonicalRouteInput,
  cellPatches,
  writePreviewSchema,
  type JsonValue,
  type RouteStatePatch,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { product, takeoffsWork } from "@pe/rooms-contract/product";
import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { Input } from "@pe/kit/lang/input";
import { PlainList, useList } from "@pe/kit/lang/list";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { Pane } from "@pe/kit/lang/pane";
import type { TeachingLayout } from "@pe/kit/lang/teach";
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

const TAKEOFFS_TEACHING: TeachingLayout = {
  id: "adoption",
  label: "View adoption",
  purpose: "Choose plans and stage designer region names and system tags",
};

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
  const watchWorks = useMemo(() => [work.key], [work.key]);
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

  return (
    <WorkRoute
      route="takeoffs"
      teaching={TAKEOFFS_TEACHING}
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
      <Pane title="View adoption" scroll="auto" busy={core.loading}>
        <section aria-label="Adopt zoning regions" className="py-2 whitespace-normal">
          {unreadable.map((row, index) => (
            <OutcomeLine
              key={index}
              kind="refused"
              label="Unreadable record"
              says={`${row.parameter}: ${row.reason}`}
            />
          ))}
          {plans.error ? (
            <OutcomeLine kind="refused" label="Plans unavailable" says={plans.error} />
          ) : null}
          <fieldset>
            <legend>Plans</legend>
            {levels.flatMap((level) =>
              level.views.map((plan) => (
                <label key={plan.view} className="flex items-center gap-2">
                  <Input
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
          <div className="flex gap-2 py-1">
            <Button
              label="refresh"
              onClick={() => {
                core.refresh();
                plans.refresh();
                captures.refresh();
              }}
            >
              refresh
            </Button>
            <ReviewedCommandButton
              command={handle("takeoffs.adopt")}
              label="adopt"
              target={target}
              refusal={
                readOnly ?? (rows.some((row) => row.checked) ? null : "Select regions to adopt")
              }
              prepare={async () => {
                const request = adoptRequest(rows);
                if (!request) throw Error("Select regions to adopt");
                const existing = work.doc?.writeIntent?.["takeoffs.adopt"]?.edit?.value;
                if (canonicalRouteInput(existing) !== canonicalRouteInput(request)) {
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
                }
                return {};
              }}
              present={(result) => {
                const preview = writePreviewSchema.parse(result);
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
          {rows.length === 0 ? (
            <EmptyState story="scope" exit="Choose plans that hold designer-drawn regions">
              No regions on the chosen plans
            </EmptyState>
          ) : (
            rows.map((row) => (
              <div key={row.key} className="flex items-center gap-2 py-1">
                <Input
                  type="checkbox"
                  aria-label={`Select ${row.name} in ${row.viewName}`}
                  checked={row.checked}
                  onChange={(event) => choose(row, { checked: event.target.checked })}
                />
                <Input
                  aria-label={`Name of ${row.name}`}
                  key={row.name}
                  defaultValue={row.name}
                  onBlur={(event) =>
                    event.target.value !== row.name && choose(row, { name: event.target.value })
                  }
                />
                <Input
                  aria-label={`System tag of ${row.name}`}
                  key={`tag:${row.systemTag}`}
                  defaultValue={row.systemTag}
                  placeholder="System tag"
                  onBlur={(event) =>
                    event.target.value !== row.systemTag &&
                    choose(row, { systemTag: event.target.value })
                  }
                />
                <span>
                  {row.viewName} · {Math.round(row.sqft)} sf{row.adopted ? " · adopted" : ""}
                  {row.unreadable ? ` · can't read: ${row.unreadable}` : ""}
                </span>
              </div>
            ))
          )}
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
  const list = useList({
    items: zones,
    keyOf: (row) => row.zone.guid,
    search: (row) => ({ text: [row.name] }),
    select: "none",
  });
  return (
    <PlainList
      list={list}
      aria-label="Saved takeoff zones"
      empty={{ message: "No adopted zones in this saved takeoff", exit: "Open the live document" }}
      row={(row) => ({
        label: row.name,
        meta: `${row.zone.lane.label} · ${row.zone.declaredSqft} sf · ${row.stage}`,
      })}
    />
  );
}
