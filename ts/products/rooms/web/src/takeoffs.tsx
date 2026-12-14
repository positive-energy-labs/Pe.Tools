import { useMemo, type ReactNode } from "react";
import { z } from "zod";
import {
  canonicalRouteInput,
  cellPatches,
  type RouteStatePatch,
  type WorkKey,
  type writePreviewSchema,
} from "@pe/host-contracts/agent";
import { product, takeoffsWork } from "@pe/rooms-contract/product";
import { List, Table, useCollection, type Column } from "@pe/ui/list";
import { Button, Empty, Input, OutcomeLine } from "@pe/ui/write";

const declared = product.routes.takeoffs;
type TakeoffsCoreData = z.output<typeof declared.core.output>["value"];
type PlansData = z.output<typeof declared.reads.plans.output>["value"];
type CapturesData = z.output<typeof declared.reads.captures.output>["value"];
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
  const views = Map.groupBy(
    rows.filter((row) => row.checked),
    (row) => row.view,
  );
  return views.size
    ? {
        views: Array.from(views, ([view, regions]) => ({
          view,
          items: regions.map(({ elementId, uniqueId, name, systemTag }) => ({
            elementId,
            uniqueId,
            name,
            systemTag,
          })),
        })),
      }
    : null;
}

type AdoptionChoice = Pick<Row, "checked" | "name" | "systemTag">;
type Reading<T> = {
  readonly data?: T;
  readonly status: string;
  readonly error: string | null;
  readonly refresh: () => void;
};

interface AdoptionCommand {
  readonly refusal: string | null;
  readonly prepare: () => Promise<Record<string, unknown>>;
  readonly present: (preview: z.output<typeof writePreviewSchema>) => {
    readonly sentence: string;
    readonly rows: readonly string[];
  };
}

interface TakeoffsScreenProps {
  readonly views: readonly string[];
  readonly capture: string;
  readonly onPlans: (views: string[]) => void;
  readonly onCapture: (capture: string) => void;
  readonly onChoice: (key: string, choice: AdoptionChoice) => void;
  readonly core: Reading<TakeoffsCoreData>;
  readonly plans: Reading<PlansData>;
  readonly captures: Reading<CapturesData>;
  readonly work: {
    readonly doc: z.output<typeof takeoffsWork.schema> | undefined;
    readonly key: WorkKey | null;
    readonly apply: (
      patches: readonly RouteStatePatch[],
      edit: { readonly label: string },
    ) => Promise<
      | { readonly ok: true; readonly revision: number }
      | { readonly ok: false; readonly error: string }
    >;
  };
  readonly readOnly: string | null;
  readonly say: (notice: string | null) => void;
  readonly adopt: (command: AdoptionCommand) => ReactNode;
}

export function TakeoffsScreen({
  views,
  capture,
  onPlans,
  onCapture,
  onChoice,
  core,
  plans,
  captures,
  work,
  readOnly,
  say,
  adopt,
}: TakeoffsScreenProps) {
  const rows = core.data?.rows ?? [];
  const unreadable = core.data?.unreadable ?? [];
  const levels = plans.data?.levels ?? [];
  const archive = captures.data;

  const choose = (row: Row, patch: Partial<AdoptionChoice>) =>
    onChoice(row.key, { checked: row.checked, name: row.name, systemTag: row.systemTag, ...patch });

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

  // The plans and regions draw once their first reads answer, so arriving rows move nothing.
  if ((core.status === "loading" && !core.data) || (plans.status === "loading" && !plans.data))
    return null;

  return (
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
                  onPlans(next);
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
        {adopt({
          refusal: readOnly ?? (rows.some((row) => row.checked) ? null : "Select regions to adopt"),
          prepare: async () => {
            const request = adoptRequest(rows);
            if (!request) throw Error("Select regions to adopt");
            const existing = work.doc?.writeIntent?.["takeoffs.adopt"]?.edit?.value;
            if (canonicalRouteInput(existing) === canonicalRouteInput(request)) return {};
            const patches = cellPatches(
              ["writeIntent"],
              "takeoffs.adopt",
              work.doc?.writeIntent?.["takeoffs.adopt"] ?? {},
              { kind: "set", rung: { value: request } },
            );
            const outcome = await work.apply(patches, { label: "Prepare adopt" });
            if (!outcome.ok) {
              say(outcome.error);
              throw Error(outcome.error);
            }
            return { work: { key: work.key, revision: outcome.revision } };
          },
          present: (preview) => {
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
          },
        })}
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
          onChange={(event) => onCapture(event.target.value)}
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
