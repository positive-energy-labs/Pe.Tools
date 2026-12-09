import * as Atom from "effect/reactivity/Atom";
import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  canonicalRouteInput,
  cellPatches,
  writePreviewSchema,
  type JsonValue,
  type RouteStatePatch,
} from "@pe/agent-contracts";
import { handle } from "@pe/agent-contracts/handle";
import { sheetCells as productSheetCells } from "@pe/agent-contracts/product";
import type { SheetBinding, SheetSlot } from "@pe/agent-contracts/slots";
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
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
import { workCellAt } from "#/work/cell-handle";
import { ReviewedCommandButton } from "#/work/command-button";
import { HistoryBoundary, RecordedPoints } from "#/work/history-rail";
import { useHostRead } from "#/work/host-read";
import { PlanPictureView } from "#/work/picture";
import { usePicturePose, useRouteSearchParams } from "#/work/search-params";
import { Sheet } from "#/work/sheet";
import { useSubjectParam } from "#/work/subject-param";
import { useWorkTimeline } from "#/work/use-timeline";
import { useWork } from "#/work/use-work";
import { WorkRoute } from "#/work/work-route";

const declared = product.routes.rooms;
const fieldLabels = productSheetCells(product);
const roleWord = { zone: "Zone", room: "Room", held: "Held" } as const;

type RoomsCoreData = NonNullable<z.output<typeof declared.core.output>["value"]>["data"];
type PlansData = NonNullable<z.output<typeof declared.reads.plans.output>["value"]>["data"];
type PlanImageData = NonNullable<z.output<typeof declared.reads.planImage.output>["value"]>["data"];
type Region = RoomsCoreData["regions"][number];

const factsOf = (row: Pick<Region, "locked" | "stale" | "touched" | "reason">) =>
  [
    row.locked && "locked",
    row.stale && "stale",
    row.touched && "edited",
    row.reason && `held: ${row.reason}`,
  ].filter((fact): fact is string => !!fact);

const regionOf = (read: RoomsCoreData | null | undefined, row: string | undefined) =>
  read?.regions.find((region) => region.subject === row);

const roomsSheetSlot: SheetSlot = {
  draft: true,
  bindings: Object.fromEntries(
    ROOM_FIELDS.map((name): [string, SheetBinding] => {
      const { domain, label, home } = fieldLabels[name];
      return [
        name,
        {
          domain,
          label,
          home,
          per: "subject",
          rowLabel: (read, row) =>
            `${label} of ${regionOf(read as RoomsCoreData | null | undefined, row)?.name || "room"}`,
          model: (read, row) => {
            const region = regionOf(read as RoomsCoreData | null | undefined, row);
            return region ? { value: region[name] } : null;
          },
        },
      ];
    }),
  ),
};

const replacementSchema = z.object({ owner: z.string(), reason: z.string() }).nullish();
const evidenceSchema = z.object({ regions: replacementSchema, registry: replacementSchema });

function presentIntent(
  result: unknown,
  sentence: string,
  rows: (intent: unknown) => string[] = () => [],
) {
  const preview = writePreviewSchema.parse(result);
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

export const Route = createFileRoute("/rooms")({
  component: RoomsRoute,
});

export function RoomsRoute() {
  const nav = useRouteSearchParams("/rooms");
  return (
    <HistoryBoundary address={nav.historyAddress}>
      {(snapshot) => <RoomsScreen {...nav} recorded={snapshot} />}
    </HistoryBoundary>
  );
}

function RoomsScreen({
  params,
  search,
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
  const view = params.get("view") ?? "";
  const roomSubject = useSubjectParam("room", params, setParams);
  const pose = usePicturePose(params, setParams);
  const [workNotice, setWorkNotice] = useState<string | null>(null);

  const work = useWork(workBinding, { route: "rooms", schema: roomsWork.schema });
  const watchWorks = useMemo(() => [work.key], [work.key]);
  const readOnly = recorded ? "Recorded snapshot is read-only" : null;

  const core = useHostRead<RoomsCoreData>(declared.core, target || fixture ? { view } : null, {
    target,
    fixture,
    watchWorks,
  });
  const plans = useHostRead<PlansData>(declared.reads.plans, target || fixture ? {} : null, {
    target,
    fixture,
    watchWorks,
  });
  const planImage = useHostRead<PlanImageData>(
    declared.reads.planImage,
    (target || fixture) && view ? { view } : null,
    { target, fixture, watchWorks },
  );

  const timeline = useWorkTimeline({
    works: watchWorks,
    document: documentKey,
    route: "rooms",
    work,
    readOnly: Boolean(recorded),
  });

  const regions = core.value?.regions ?? [];
  const levels = plans.value?.levels ?? [];
  const pickedSet = useMemo(() => new Set(roomSubject.ids), [roomSubject.ids]);
  const merging = useMemo(
    () => regions.filter((row) => row.role === "room" && pickedSet.has(row.subject)),
    [regions, pickedSet],
  );
  const tracked = plans.reading.state === "ready" ? (plans.value?.trackedRegionIds ?? null) : null;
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
    onSelect: (keys) => roomSubject.door.select([...keys]),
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
      const patches = cellPatches(["writeIntent"], commandKey, currentCell as never, {
        kind: "set",
        rung: { value: request },
      });
      const outcome = await work.apply(patches, { label });
      if (!outcome.ok) {
        setWorkNotice(outcome.error);
        throw Error(outcome.error);
      }
      return { work: { key: work.key, revision: outcome.revision } };
    }
    return {};
  };

  const planPicture = useMemo(
    () => ({
      raster: planImage.value?.raster ?? null,
      polygons: [...regions]
        .sort((a, b) => Number(b.role === "zone") - Number(a.role === "zone"))
        .map((row) => ({
          subject: row.subject,
          rings: [row.outer, ...row.holes],
          ink: row.role === "zone" ? "viz-5" : row.role === "held" ? "viz-2" : "viz-3",
        })),
    }),
    [planImage.value, regions],
  );

  const selectedPlanSet = useMemo(() => new Set(pose.selectedIds), [pose.selectedIds]);
  // The plan, the region list and the sheet light one another through one attention scope.
  const attentionSelected = useMemo(
    () => Atom.make(pickedSet as ReadonlySet<SubjectKey>),
    [pickedSet],
  );

  const onRestoreRecorded = async (snap: import("#/work/history").HistorySnapshot) => {
    const saved = snap.work.find((entry) => entry.handle.key.route === "rooms");
    if (!saved) return;
    const parsed = roomsWork.schema.safeParse(saved.doc);
    if (!parsed.success) return;
    const patches: RouteStatePatch[] = Object.entries(parsed.data).map(([key, value]) => ({
      path: [key],
      value: value as JsonValue,
    }));
    const outcome = await work.restore(patches, { label: "Restore recorded Rooms Work" });
    if (!outcome.ok) setWorkNotice(outcome.error);
  };

  const statusSays =
    workNotice ??
    work.error ??
    core.error ??
    (core.loading && !core.value ? "Loading Rooms…" : core.loading ? "Refreshing Rooms…" : null);

  const sheetVerb = (
    <ReviewedCommandButton
      key="sheet"
      name="--pe.rooms.write"
      command={handle("sheet.apply")}
      label="Write to Revit"
      target={target}
      work={work}
      refusal={readOnly ?? (target ? null : "Open a Revit project document")}
      onDone={() => {
        core.refresh();
        plans.refresh();
      }}
    />
  );

  return (
    <WorkRoute
      route="rooms"
      documentKey={documentKey}
      revision={work.revision}
      status={{
        says: statusSays,
        blocked: Boolean(workNotice || work.error || core.error),
        detail: workNotice ?? work.error ?? core.error ?? null,
        readiness:
          work.error || core.error ? "blocked" : work.loading || core.loading ? "pending" : "ready",
      }}
      verbs={[sheetVerb]}
      timeline={timeline.owner}
      recorded={
        <RecordedPoints
          document={documentKey}
          route="rooms"
          address={historyAddress}
          snapshot={recorded}
          compare={compare}
          onRestore={recorded ? onRestoreRecorded : undefined}
        />
      }
      subjectDoor={roomSubject.door}
    >
      <AttentionScope doc={documentKey ?? "rooms:unbound"} selected={attentionSelected}>
        <Split
          id="rooms-split"
          axis="row"
          sized={{ side: "start", px: 520 }}
          startSide={{ floor: 320 }}
          endSide={{ floor: 320 }}
          start={
            <Split
              id="rooms-left-split"
              axis="column"
              sized={{ side: "end", px: 320 }}
              startSide={{ floor: 160 }}
              endSide={{ floor: 160 }}
              start={
                <Pane
                  id="roster"
                  title="Rooms"
                  help="Choose a plan and its rooms"
                  scroll="auto"
                  busy={core.loading}
                >
                  <section aria-label="Rooms" className="flex flex-col gap-1 whitespace-normal">
                    <label>
                      Plan{" "}
                      <select
                        aria-label="Plan"
                        value={view}
                        onChange={(event) => setParams({ view: event.target.value || null })}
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
                    {(core.value?.unreadable ?? []).map((row, index) => (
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
                              onPress={() =>
                                void workCellAt(work, [field, regionCode(uniqueId)], {
                                  readOnly,
                                  onOutcome: (outcome) =>
                                    !outcome.ok && setWorkNotice(outcome.error),
                                }).clear({ label })
                              }
                            >
                              Discard {fieldLabels[field].label}: {fields[field]}
                            </Button>
                          );
                        })}
                      </div>
                    ))}
                    {/* Each named button and its outcome slot share a grid row, so a landing outcome moves nothing. */}
                    <div className="grid grid-cols-[auto_1fr] items-center gap-1">
                      <ReviewedCommandButton
                        name="--pe.rooms.partition"
                        command={handle("rooms.partition")}
                        label="Partition"
                        target={target}
                        work={work}
                        refusal={
                          readOnly ?? (view && !core.value?.missing ? null : "Choose a plan")
                        }
                        prepare={async () => {
                          if (!view || core.value?.missing) throw Error("Choose a plan");
                          return stageCommandIntent("rooms.partition", "Prepare partition", {
                            view,
                          });
                        }}
                        present={(preview) =>
                          presentIntent(
                            preview,
                            "Create rooms and held regions from the partition, removing prior regions that do not match. Keep locked and matched rooms.",
                          )
                        }
                        onDone={() => {
                          core.refresh();
                          plans.refresh();
                        }}
                      />
                      <ReviewedCommandButton
                        name="--pe.rooms.merge"
                        command={handle("rooms.merge")}
                        label="Merge"
                        target={target}
                        work={work}
                        refusal={
                          readOnly ??
                          (merging.length >= 2 ? null : "Pick two or more rooms on the plan")
                        }
                        prepare={async () => {
                          const ids = merging.map((row) => row.subject);
                          if (ids.length < 2) throw Error("Pick two or more rooms on the plan");
                          return stageCommandIntent("rooms.merge", "Prepare merge", {
                            view,
                            regions: ids,
                          });
                        }}
                        present={(preview) =>
                          presentIntent(
                            preview,
                            "Delete the selected room regions and create one locked room.",
                            (authored) => {
                              const intent =
                                product.commands["rooms.merge"].authoredInput.safeParse(authored);
                              return intent.success
                                ? intent.data.regions.map(
                                    (region) => `Delete region ${regionId(region)}`,
                                  )
                                : [];
                            },
                          )
                        }
                        onDone={() => {
                          core.refresh();
                          plans.refresh();
                        }}
                      />
                    </div>
                    {core.loading && core.value ? (
                      <p role="status">Reading the plan; showing the last rooms</p>
                    ) : null}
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
                </Pane>
              }
              end={
                <Pane id="fields" title="Fields" help="State each room's fields" scroll="auto">
                  <Sheet
                    slot={roomsSheetSlot}
                    work={work}
                    read={core.value}
                    rows={roomSubject.ids}
                    target={target}
                    search={search}
                    readOnly={readOnly}
                    onWorkOutcome={(outcome) => setWorkNotice(outcome.ok ? null : outcome.error)}
                  />
                </Pane>
              }
            />
          }
          end={
            <PlanPictureView
              plan={planPicture}
              name="Rooms"
              viewport={pose.page.viewport}
              onViewport={(viewport) => pose.setPage({ viewport })}
              selected={selectedPlanSet}
              onSelect={(subject) => {
                pose.setSelected([subject]);
                roomSubject.door.select([subject]);
              }}
            />
          }
        />
      </AttentionScope>
    </WorkRoute>
  );
}
