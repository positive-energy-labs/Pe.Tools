import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  canonicalRouteInput,
  cellPatches,
  writePreviewSchema,
  type JsonValue,
} from "@pe/host-contracts/agent";
import { handle } from "@pe/host-contracts/agent/handle";
import { sheetCells as productSheetCells } from "@pe/host-contracts/agent/product";
import { subjectRefCodeSchema } from "@pe/host-contracts/agent/subject-ref";
import {
  product,
  ROOM_FIELDS,
  regionCode,
  regionId,
  roomsWork,
  stagedRegions,
} from "@pe/rooms-contract/product";
import { roomsSheetSlot } from "@pe/rooms-contract/slots";
import { AttentionScope, type SubjectKey } from "@pe/web-kernel/attention";
import { List, useCollection } from "@pe/ui/list";
import { Pane, Split } from "@pe/ui/pane";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
import { workCellAt } from "#/work/cell-handle";
import { ReviewedCommandButton } from "#/work/command-button";
import { useHostRead } from "#/work/host-read";
import { PlanPictureView } from "#/work/picture";
import { Sheet } from "#/work/sheet";
import { WorkRoute, openSet, type WorkSurface, type WorkView } from "#/work/work-route";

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
  return (
    <WorkRoute
      route="rooms"
      work={{ schema: roomsWork.schema, restoreLabel: "Restore recorded Rooms Work" }}
      screen={useRoomsScreen}
    />
  );
}

function useRoomsScreen(s: WorkSurface<"rooms", typeof roomsWork.schema>): WorkView {
  const { work, works: watchWorks, readOnly, notice: workNotice, say: setWorkNotice } = s;
  const { page, patch, selected, select, search, document: documentKey, target, fixture } = s.place;
  const { view } = page;
  const roomSubject = useMemo(
    () => openSet(page.room, (room) => patch({ room })),
    [page.room, patch],
  );

  const roomScope = useMemo<Parameters<typeof declared.core.args>[0]["room"]>(() => {
    if (roomSubject.value.kind === "all") return { kind: "all" };
    return {
      kind: "ids",
      ids: roomSubject.value.ids.flatMap((id) => {
        const parsed = subjectRefCodeSchema.safeParse(id);
        return parsed.success ? [parsed.data] : [];
      }),
    };
  }, [roomSubject.value]);

  const core = useHostRead<RoomsCoreData>(
    declared.core,
    target || fixture ? declared.core.args({ view, room: roomScope }) : null,
    {
      target,
      fixture,
      watchWorks,
    },
  );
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

  const selectedPlanSet = useMemo(() => new Set(selected), [selected]);
  // The plan, the region list and the sheet light one another through one attention scope.
  const attentionSelected = useMemo(
    () => Atom.make(pickedSet as ReadonlySet<SubjectKey>),
    [pickedSet],
  );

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

  return {
    stale: core.reading.state === "refreshing" || core.reading.state === "stale",
    works: core.reading.publication?.works,
    status: {
      says: statusSays,
      blocked: Boolean(workNotice || work.error || core.error),
      detail: workNotice ?? work.error ?? core.error ?? null,
      readiness:
        work.error || core.error ? "blocked" : work.loading || core.loading ? "pending" : "ready",
    },
    verbs: [sheetVerb],
    subject: roomSubject.door,
    panes: (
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
              viewport={page.viewport}
              onViewport={(viewport) => void patch({ viewport })}
              selected={selectedPlanSet}
              onSelect={(subject) => {
                void select([subject]);
                roomSubject.door.select([subject]);
              }}
            />
          }
        />
      </AttentionScope>
    ),
  };
}
