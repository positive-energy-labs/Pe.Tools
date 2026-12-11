import * as Atom from "effect/reactivity/Atom";
import { useMemo, type ComponentType, type ReactNode } from "react";
import { z } from "zod";
import {
  canonicalRouteInput,
  cellPatches,
  writePreviewSchema,
  type ExecutionTarget,
  type JsonValue,
  type RouteStatePatch,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import type { PlanPicture } from "@pe/host-contracts/agent/slots";
import { sheetCells as productSheetCells } from "@pe/host-contracts/agent/product";
import type { SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import {
  product,
  ROOM_FIELDS,
  regionCode,
  regionId,
  roomsWork,
  stagedRegions,
} from "@pe/rooms-contract/product";
import { AttentionScope, type SubjectKey } from "@pe/web-kernel/attention";
import { List, useCollection } from "@pe/ui/list";
import { Button, Empty, OutcomeLine, type CommandName } from "@pe/ui/write";

const declared = product.routes.rooms;
const fieldLabels = productSheetCells(product);
const roleWord = { zone: "Zone", room: "Room", held: "Held" } as const;

type RoomsCoreData = z.output<typeof declared.core.output>["value"];
type PlansData = z.output<typeof declared.reads.plans.output>["value"];
type PlanImageData = z.output<typeof declared.reads.planImage.output>["value"];
type Region = RoomsCoreData["regions"][number];

const factsOf = (row: Pick<Region, "locked" | "stale" | "touched" | "reason">) =>
  [
    row.locked && "locked",
    row.stale && "stale",
    row.touched && "edited",
    row.reason && `held: ${row.reason}`,
  ].filter((fact): fact is string => !!fact);

const replacementSchema = z.object({ owner: z.string(), reason: z.string() }).nullish();
const evidenceSchema = z.object({ regions: replacementSchema, registry: replacementSchema });

function presentIntent(
  preview: z.output<typeof writePreviewSchema>,
  sentence: string,
  rows: (intent: unknown) => string[] = () => [],
) {
  const records = evidenceSchema.safeParse(preview.evidence).data;
  return {
    sentence,
    rows: [
      ...rows(preview.authoredIntent),
      ...Object.values(records ?? {}).flatMap((record) =>
        record ? [`Replacement needed for ${record.owner}: ${record.reason}`] : [],
      ),
    ],
  };
}

interface RegionCommand {
  readonly refusal: string | null;
  readonly prepare: () => Promise<Record<string, unknown>>;
  readonly present: (preview: z.output<typeof writePreviewSchema>) => {
    readonly sentence: string;
    readonly rows: readonly string[];
  };
}

interface RoomsScreenProps {
  readonly place: {
    readonly page: { readonly view: string };
    readonly document: string | null;
    readonly target: ExecutionTarget | null;
    readonly patch: (change: { readonly view: string }) => unknown;
  };
  readonly subject: {
    readonly ids: readonly SubjectRefCode[];
    readonly door: { readonly select: (ids: readonly string[]) => void };
  };
  readonly regions: RoomsCoreData | undefined;
  readonly plans: {
    readonly data?: PlansData;
    readonly status: string;
    readonly error: string | null;
  };
  readonly raster: PlanImageData["raster"] | null;
  readonly work: {
    readonly doc: z.output<typeof roomsWork.schema> | undefined;
    readonly key: WorkKey | null;
    readonly revision: number | undefined;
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
  readonly clearMissing: (path: readonly [string, string], label: string) => void;
  readonly children: (roster: ReactNode, picture: PlanPicture) => ReactNode;
  readonly Command: ComponentType<
    RegionCommand & {
      readonly name: CommandName;
      readonly command: { readonly key: string; readonly plan?: { readonly key: string } };
      readonly label: string;
      readonly target: ExecutionTarget | null;
      readonly work: { readonly key: WorkKey | null; readonly revision?: number };
    }
  >;
  readonly commandGroupClassName: string;
}

export function RoomsScreen({
  place,
  subject,
  regions: data,
  plans,
  raster,
  work,
  readOnly,
  say,
  clearMissing,
  children,
  Command,
  commandGroupClassName,
}: RoomsScreenProps) {
  const {
    page: { view },
    document,
    target,
    patch,
  } = place;
  const { ids: roomIds, door } = subject;
  const regions = data?.regions ?? [];
  const levels = plans.data?.levels ?? [];
  const pickedSet = useMemo(() => new Set(roomIds), [roomIds]);
  const merging = useMemo(
    () => regions.filter((row) => row.role === "room" && pickedSet.has(row.subject)),
    [regions, pickedSet],
  );
  const tracked = plans.status === "ready" ? (plans.data?.trackedRegionIds ?? null) : null;
  const missing = useMemo(() => {
    if (!tracked || !work.doc) return [];
    return stagedRegions(work.doc).regions.filter(({ uniqueId }) => !tracked.includes(uniqueId));
  }, [tracked, work.doc]);

  const list = useCollection({
    nodes: useMemo(() => regions.map((item) => ({ key: item.subject, item })), [regions]),
    text: (row) => `${roleWord[row.role]} ${row.name}`,
    subject: (row) => row.subject,
    selection: "many",
    selected: pickedSet,
    onSelect: (keys) => door.select([...keys]),
    onPick: () => {},
  });

  const stageCommandIntent = async (
    commandKey: "rooms.partition" | "rooms.merge",
    label: string,
    request: JsonValue,
  ) => {
    const existing = work.doc?.writeIntent?.[commandKey]?.edit?.value;
    if (canonicalRouteInput(existing) !== canonicalRouteInput(request)) {
      const currentCell = work.doc?.writeIntent?.[commandKey] ?? {};
      const patches = cellPatches(["writeIntent"], commandKey, currentCell, {
        kind: "set",
        rung: { value: request },
      });
      const outcome = await work.apply(patches, { label });
      if (!outcome.ok) {
        say(outcome.error);
        throw Error(outcome.error);
      }
      return { work: { key: work.key, revision: outcome.revision } };
    }
    return {};
  };

  const planPicture = useMemo<PlanPicture>(
    () => ({
      raster,
      polygons: regions
        .toSorted((a, b) => Number(b.role === "zone") - Number(a.role === "zone"))
        .map((row) => ({
          subject: row.subject,
          rings: [row.outer, ...row.holes],
          ink: row.role === "zone" ? "viz-5" : row.role === "held" ? "viz-2" : "viz-3",
        })),
    }),
    [raster, regions],
  );

  // The plan, the region list and the sheet light one another through one attention scope.
  const attentionSelected = useMemo(
    () => Atom.make<ReadonlySet<SubjectKey>>(pickedSet),
    [pickedSet],
  );

  const partition: RegionCommand = {
    refusal: readOnly ?? (view && !data?.missing ? null : "Choose a plan"),
    prepare: async () => {
      if (!view || data?.missing) throw Error("Choose a plan");
      return stageCommandIntent("rooms.partition", "Prepare partition", { view });
    },
    present: (preview) =>
      presentIntent(
        preview,
        "Create rooms and held regions from the partition, removing prior regions that do not match. Keep locked and matched rooms.",
      ),
  };
  const merge: RegionCommand = {
    refusal: readOnly ?? (merging.length >= 2 ? null : "Pick two or more rooms on the plan"),
    prepare: async () => {
      const ids = merging.map((row) => row.subject);
      if (ids.length < 2) throw Error("Pick two or more rooms on the plan");
      return stageCommandIntent("rooms.merge", "Prepare merge", { view, regions: ids });
    },
    present: (preview) =>
      presentIntent(
        preview,
        "Delete the selected room regions and create one locked room.",
        (authored) => {
          const intent = product.commands["rooms.merge"].authoredInput.safeParse(authored);
          return intent.success
            ? intent.data.regions.map((region) => `Delete region ${regionId(region)}`)
            : [];
        },
      ),
  };

  const roster = (
    <section aria-label="Rooms" className="flex flex-col gap-1 whitespace-normal">
      <label>
        Plan{" "}
        <select
          aria-label="Plan"
          value={view}
          onChange={(event) => void patch({ view: event.target.value })}
        >
          <option value="">Choose a plan</option>
          {levels.flatMap((level) =>
            level.views.map((plan) => (
              <option key={plan.view} value={plan.view}>
                {level.name} · {plan.name} · {plan.type}
              </option>
            )),
          )}
        </select>
      </label>
      {plans.error ? (
        <OutcomeLine kind="refused" text={`Plans unavailable · ${plans.error}`} />
      ) : null}
      {(data?.unreadable ?? []).map((row, index) => (
        <OutcomeLine
          key={index}
          kind="refused"
          text={`Unreadable record · ${row.parameter}: ${row.reason}`}
        />
      ))}
      {missing.map(({ uniqueId, ...fields }) => (
        <div key={uniqueId}>
          <OutcomeLine kind="refused" text={`Missing region · ${uniqueId}`} />
          {ROOM_FIELDS.filter((field) => fields[field] !== undefined).map((field) => {
            const label = `Discard ${fieldLabels[field].label} for missing region ${uniqueId}`;
            return (
              <Button
                key={field}
                label={label}
                onPress={() => clearMissing([field, regionCode(uniqueId)], label)}
              >
                Discard {fieldLabels[field].label}: {fields[field]}
              </Button>
            );
          })}
        </div>
      ))}
      <div className={commandGroupClassName}>
        <Command
          name="--pe.rooms.partition"
          command={handle("rooms.partition")}
          label="Partition"
          target={target}
          work={work}
          {...partition}
        />
        <Command
          name="--pe.rooms.merge"
          command={handle("rooms.merge")}
          label="Merge"
          target={target}
          work={work}
          {...merge}
        />
      </div>
      <List
        of={list}
        label="Regions"
        search
        empty={
          <Empty story="scope" exit="Draw a zone in Revit, then partition this plan">
            No zones or rooms on this plan
          </Empty>
        }
        row={(row) => ({
          title: `${roleWord[row.role]} ${row.name || "Unnamed"}`,
          meta: [`${Math.round(row.sqft)} sf`, ...factsOf(row)].join(" · "),
        })}
      />
    </section>
  );

  return (
    <AttentionScope doc={document ?? "rooms:unbound"} selected={attentionSelected}>
      {children(roster, planPicture)}
    </AttentionScope>
  );
}
