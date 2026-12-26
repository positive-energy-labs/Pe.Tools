import * as Atom from "effect/reactivity/Atom";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  HOST_STAMPS,
  workKey,
  type CellWrite,
  type DocumentKey,
  type JsonValue,
  type PicturePage,
  type RanOn,
  type ReadingState,
  type RouteKey,
  type RouteStatePatch,
  type WorkKey,
  type WorkProblem,
} from "@pe/host-contracts/agent";
import { sayValue } from "@pe/host-contracts/agent/cell-kind";
import { subjectRefCodeSchema, type SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import {
  AttentionDocument,
  AttentionScope,
  type Members,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { ElementIndexContext, elementIndex } from "@pe/web-kernel/element-index";
import { NativeObservationScope, observationOf } from "@pe/web-kernel/revit/observation";
import { SubjectDoor, type AdmittedSubject } from "@pe/web-kernel/shell/subject";
import { OutcomeLine, press, useKeys } from "@pe/ui/write";
import { usePlace } from "#/frame/navigation";
import { RouteBand } from "#/navigation/route-controls";
import { workCellAt } from "./cell-handle";
import { cellWords, type CellWords } from "./cell-words";
import type { HistorySnapshot } from "./history";
import { HistoryBoundary, RecordedPoints } from "./history-rail";
import { HistoryControls, ShellTimelineBand } from "./shell-timeline";
import { SituationBand, TimelineButtons } from "./situation-band";
import type { ReadResult } from "./use-read";
import { useWorkTimeline } from "./use-timeline";
import {
  useWorks,
  type BoundWorkHandle,
  type CellEditOptions,
  type WorkBinding,
  type WorkOutcome,
  type WorkSetEntrySpec,
  type useWork,
} from "./use-work";

type Place<R extends RouteKey> = ReturnType<typeof usePlace<R>>;
type Doc = z.ZodType<Record<string, unknown>>;

export interface RouteWork<R extends RouteKey, S extends Doc = Doc> {
  readonly route?: string;
  readonly schema: S;
  readonly restoreLabel: string;
  readonly describeEdit?: (history: unknown) => { readonly label?: string } | undefined;
  readonly bind?: (page: Place<R>["page"], document: DocumentKey | null) => WorkBinding;
}

type RouteWorksMap<R extends RouteKey> = Readonly<Record<string, RouteWork<R, Doc>>>;

type BoundWorkMap<W extends RouteWorksMap<RouteKey>> = {
  readonly [K in keyof W]: BoundWorkHandle<z.output<W[K]["schema"]>>;
};

export interface WorkSurface<
  R extends RouteKey,
  S extends Doc = Doc,
  W extends RouteWorksMap<R> = Readonly<Record<string, RouteWork<R, Doc>>>,
> {
  readonly place: Place<R>;
  readonly work: ReturnType<typeof useWork<S>>;
  readonly works: BoundWorkMap<W>;
  readonly workState: ReadingState<z.output<S>>;
  readonly readOnly: string | null;
  readonly writeRefusal: string | null;
  readonly notice: string | null;
  readonly say: (notice: string | null) => void;
  readonly onWorkOutcome: (outcome: WorkOutcome) => void;
  readonly edit: (
    edits: readonly CellWrite[],
    label?: string,
    options?: CellEditOptions,
  ) => Promise<WorkOutcome>;
  readonly patchWork: (
    patches: readonly RouteStatePatch[],
    history?: unknown,
  ) => Promise<{ readonly code?: string; readonly message: string } | null>;
  readonly cellAt: (path: readonly [string, ...string[]]) => ReturnType<typeof workCellAt>;
  readonly statusOf: (
    primary: Pick<ReadResult<unknown>, "error" | "status" | "data">,
    loading: string,
  ) => NonNullable<WorkView["status"]>;
}

export interface WorkView {
  readonly ranOn?: RanOn | null;
  readonly stale?: boolean;
  readonly words?: CellWords;
  readonly works?: readonly WorkKey[];
  readonly context?: ReactNode;
  readonly status?: {
    readonly says: string | null;
    readonly blocked?: boolean;
    readonly detail?: string | null;
    readonly readiness?: "ready" | "pending" | "blocked";
  };
  readonly verbs?: readonly ReactNode[];
  readonly subject?: AdmittedSubject | null;
  readonly attention?: {
    readonly selected: readonly SubjectKey[];
    readonly members: Members;
    readonly references: readonly {
      readonly elementId: number;
      readonly uniqueId?: string | null;
    }[];
  };
  readonly panes: ReactNode;
}

type OpenSet =
  | { readonly kind: "all" }
  | { readonly kind: "ids"; readonly ids: readonly SubjectRefCode[] };

export function openSet<V extends OpenSet>(
  value: V,
  write: (next: { kind: "all" } | { kind: "ids"; ids: SubjectRefCode[] }) => unknown,
  options: { readonly multiple?: boolean; readonly max?: number } = {},
) {
  const multiple = options.multiple !== false;
  const { max } = options;
  const ids = value.kind === "ids" ? value.ids : [];
  const codes = (given: readonly unknown[]) =>
    given.flatMap((id) => subjectRefCodeSchema.safeParse(id).data ?? []);
  const set = (given: readonly unknown[]) => {
    const next = [...new Set(codes(given))];
    void write({ kind: "ids", ids: max === undefined ? next : next.slice(0, max) });
  };
  const door: AdmittedSubject = {
    all: () => void (multiple && write({ kind: "all" })),
    clear: () => set([]),
    toggle: (id) => {
      if (!multiple) return set(ids[0] === id ? [] : [id]);
      set(ids.some((item) => item === id) ? ids.filter((item) => item !== id) : [...ids, id]);
    },
    toggleRefusal: (id) =>
      max !== undefined && !ids.some((item) => item === id) && ids.length >= max
        ? `At most ${max} open at once`
        : null,
    add: (more) => set(multiple ? [...ids, ...more] : codes(more).slice(-1)),
    remove: (id) => set(ids.filter((item) => item !== id)),
    select: (picked) => set(multiple ? picked : picked.slice(0, 1)),
    setActive: (id) => set(multiple ? [id, ...ids.filter((item) => item !== id)] : [id]),
  };
  return { value, ids, door };
}

type Pose = Omit<PicturePage, "selected" | "issue">;
export function picturePose(
  pose: Pose,
  selected: readonly string[],
  write: (change: Partial<Pose>) => unknown,
  select: (ids: readonly string[]) => unknown,
): { readonly page: PicturePage; readonly setPage: (patch: Partial<PicturePage>) => void } {
  const first = selected[0] ?? "";
  return {
    page: { ...pose, selected: first, issue: first.startsWith("issue:") ? first.slice(6) : "" },
    setPage: ({ selected: picked, issue, ...change }) => {
      if (Object.keys(change).length) void write(change);
      if (picked !== undefined) void select(picked ? [picked] : []);
      else if (issue !== undefined) void select(issue ? [`issue:${issue}`] : []);
    },
  };
}

const OBSERVED_WORK_KEYS = new Set([
  "basis",
  "reading",
  "snapshot",
  "takenAt",
  "readback",
  "consent",
]);

function stripWorkStamps(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => stripWorkStamps(item));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "invalid") continue;
    if (parentKey === "edit" && HOST_STAMPS.some((stamp) => stamp === key)) continue;
    out[key] = stripWorkStamps(child, key);
  }
  return out;
}

export function restorePatches(saved: Record<string, unknown>, live: unknown): RouteStatePatch[] {
  const patches: RouteStatePatch[] = [];
  const written = new Set<string>();
  for (const [key, value] of Object.entries(saved)) {
    if (OBSERVED_WORK_KEYS.has(key)) continue;
    const json = z.json().safeParse(stripWorkStamps(value, key));
    if (json.success) {
      written.add(key);
      patches.push({ path: [key], value: json.data satisfies JsonValue });
    }
  }
  if (live && typeof live === "object" && !Array.isArray(live)) {
    for (const key of Object.keys(live)) {
      if (OBSERVED_WORK_KEYS.has(key) || written.has(key)) continue;
      patches.push({ path: [key] });
    }
  }
  return patches;
}

export interface RestorableWork {
  readonly key: WorkKey | null;
  readonly schema: Doc;
  readonly restoreLabel: string;
  readonly restore: BoundWorkHandle["restore"];
}

export function resolveRestorableWorks(
  document: DocumentKey | null,
  bound: readonly RestorableWork[],
  snapshot: HistorySnapshot,
) {
  if (!document || snapshot.point.document !== document) return [];
  const savedByAddress = new Map(
    snapshot.work.map((entry) => [workKey(entry.handle.key), entry] as const),
  );
  const seen = new Set<string>();
  const matched: {
    readonly target: RestorableWork;
    readonly saved: HistorySnapshot["work"][number];
  }[] = [];
  for (const target of bound) {
    if (!target.key) continue;
    if (target.key.binding === "document" && target.key.target !== document) continue;
    const address = workKey(target.key);
    if (seen.has(address)) continue;
    const saved = savedByAddress.get(address);
    if (!saved) continue;
    seen.add(address);
    matched.push({ target, saved });
  }
  return matched;
}

export async function restoreRecordedWorks(
  document: DocumentKey | null,
  bound: readonly RestorableWork[],
  snapshot: HistorySnapshot,
): Promise<string | null> {
  if (!document || snapshot.point.document !== document) {
    return "Cannot restore: checkpoint belongs to a different document";
  }
  const activeBound = bound.filter(
    (item) => item.key && (item.key.binding !== "document" || item.key.target === document),
  );
  if (!activeBound.length) {
    return "Cannot restore: live Work binding does not match this checkpoint";
  }
  const matched = resolveRestorableWorks(document, activeBound, snapshot);
  if (!matched.length) {
    return "Cannot restore: checkpoint holds no Work for this view and document";
  }
  const validated: {
    readonly target: RestorableWork;
    readonly data: Record<string, unknown>;
  }[] = [];
  for (const { target, saved } of matched) {
    const parsed = target.schema.safeParse(saved.doc);
    if (!parsed.success) {
      return "Cannot restore: recorded Work does not match the current schema";
    }
    validated.push({ target, data: parsed.data });
  }
  for (const { target, data } of validated) {
    const outcome = await target.restore((liveDoc) => restorePatches(data, liveDoc), {
      pointId: snapshot.point.id,
      label: target.restoreLabel,
    });
    if (!outcome.ok) return outcome.error;
  }
  return null;
}

function unusedValue(words: CellWords, { path, stored }: WorkProblem) {
  const edit = path.indexOf("edit");
  const cell = edit < 0 ? path : path.slice(0, edit);
  const value = z.object({ value: z.unknown() }).safeParse(stored).data?.value ?? stored;
  return `${words.label(cell)}: the stored value ${sayValue(value)} is not one it takes now, so it is not used. Type a new value or undo the edit that stored it.`;
}

const noWork = z.record(z.string(), z.unknown());

export function WorkRoute<
  R extends RouteKey,
  S extends Doc = Doc,
  W extends RouteWorksMap<R> = Readonly<Record<string, RouteWork<R, Doc>>>,
>(props: {
  readonly route: R;
  readonly work?: RouteWork<R, S>;
  readonly works?: W;
  readonly screen: (surface: WorkSurface<R, S, W>) => WorkView;
}) {
  const place = usePlace(props.route);
  return (
    <HistoryBoundary address={place.historyAddress}>
      {(recorded) => (
        <Owner key={recorded?.point.id ?? "live"} {...props} place={place} recorded={recorded} />
      )}
    </HistoryBoundary>
  );
}

function Owner<R extends RouteKey, S extends Doc, W extends RouteWorksMap<R>>({
  route,
  work: tool,
  works: extraTools,
  screen,
  place,
  recorded,
}: {
  readonly route: R;
  readonly work?: RouteWork<R, S>;
  readonly works?: W;
  readonly screen: (surface: WorkSurface<R, S, W>) => WorkView;
  readonly place: Place<R>;
  readonly recorded?: HistorySnapshot;
}) {
  const scope = useRef<HTMLDivElement>(null);
  const [notice, say] = useState<string | null>(null);
  const onWorkOutcome = (outcome: WorkOutcome) => say(outcome.ok ? null : outcome.error);
  const { document } = place;

  const primarySpec: WorkSetEntrySpec = {
    name: "__primary__",
    binding: !tool ? null : tool.bind ? tool.bind(place.page, document) : place.workBinding,
    route: tool?.route ?? route,
    schema: tool?.schema ?? noWork,
  };
  const extraEntries = Object.entries(extraTools ?? {});
  const extraSpecs: WorkSetEntrySpec[] = extraEntries.map(([name, item]) => ({
    name,
    binding: item.bind ? item.bind(place.page, document) : place.workBinding,
    route: item.route ?? route,
    schema: item.schema,
  }));
  const allSpecs = tool
    ? [primarySpec, ...extraSpecs]
    : extraSpecs.length
      ? extraSpecs
      : [primarySpec];
  const workSet = useWorks(allSpecs, {
    product: tool?.route ?? allSpecs[0]?.route ?? route,
    surface: route,
  });
  const primaryWork = tool ? workSet.byName["__primary__"]! : workSet.entries[0]!;
  const namedWorks = Object.fromEntries(
    extraEntries.map(([name]) => [name, workSet.byName[name]!]),
  ) as unknown as BoundWorkMap<W>;
  const readOnly = recorded ? "Recorded snapshot is read-only" : null;

  const surface: WorkSurface<R, S, W> = {
    place,
    work: primaryWork as unknown as ReturnType<typeof useWork<S>>,
    works: namedWorks,
    readOnly,
    writeRefusal: readOnly ?? (place.target ? null : "Open a Revit project document"),
    notice,
    say,
    onWorkOutcome,
    edit: workSet.edit,
    workState: primaryWork.error
      ? { state: "refused", reason: primaryWork.error }
      : primaryWork.doc === undefined
        ? { state: "reading" }
        : readOnly
          ? { state: "refused", reason: readOnly }
          : { state: "ready", value: primaryWork.doc as never },
    patchWork: async (patches, history) => {
      if (readOnly) return { code: "refused", message: readOnly };
      const meta = z.json().safeParse(history).data;
      const label =
        (history === undefined ? undefined : tool?.describeEdit?.(history)?.label) ??
        z.object({ label: z.string() }).safeParse(history).data?.label;
      const outcome = await primaryWork.apply(patches, {
        ...(label ? { label } : {}),
        ...(meta !== undefined && history !== undefined ? { meta } : {}),
      });
      onWorkOutcome(outcome);
      return outcome.ok
        ? null
        : { code: outcome.stale ? "stale_revision" : "refused", message: outcome.error };
    },
    cellAt: (path) => workCellAt(primaryWork, path, { readOnly, onOutcome: onWorkOutcome }),
    statusOf: (primary, loading) => {
      const workError = workSet.entries.find((entry) => entry.error)?.error ?? null;
      const workLoading = workSet.entries.some((entry) => entry.loading);
      return {
        says:
          notice ??
          workError ??
          primary.error ??
          (primary.status === "loading" && !primary.data ? loading : null),
        blocked: Boolean(notice || workError || primary.error),
        detail: notice ?? workError ?? primary.error ?? null,
        readiness:
          workError || primary.error
            ? "blocked"
            : workLoading || primary.status === "loading"
              ? "pending"
              : "ready",
      };
    },
  };
  const view = screen(surface);

  const timelineWorks = useMemo(() => {
    const out: WorkKey[] = [];
    const seen = new Set<string>();
    for (const key of [...workSet.keys, ...(view.works ?? [])]) {
      const address = workKey(key);
      if (seen.has(address)) continue;
      seen.add(address);
      out.push(key);
    }
    return out;
  }, [workSet.keys, view.works]);
  const timeline = useWorkTimeline({
    works: timelineWorks,
    document,
    route,
    work: primaryWork.key ? primaryWork : null,
    readOnly: Boolean(recorded),
  });
  const steps = Boolean(tool || extraEntries.length || view.works);
  const step = (direction: "undo" | "redo") => () => void press(`--pe.work.${direction}`, "human");
  useKeys(
    [
      { chord: "Mod+Z", label: "undo", run: step("undo") },
      { chord: "Mod+Shift+Z", label: "redo", run: step("redo") },
      { chord: "Mod+Y", label: "redo", run: step("redo") },
    ],
    scope,
    { enabled: steps },
  );

  const restorable: RestorableWork[] = [
    ...(tool
      ? [
          {
            key: primaryWork.key,
            schema: tool.schema,
            restoreLabel: tool.restoreLabel,
            restore: primaryWork.restore,
          },
        ]
      : []),
    ...extraEntries.map(([name, item]) => {
      const entry = workSet.byName[name]!;
      return {
        key: entry.key,
        schema: item.schema,
        restoreLabel: item.restoreLabel,
        restore: entry.restore,
      };
    }),
  ];

  const restore = async (snapshot: HistorySnapshot) => {
    const failure = await restoreRecordedWorks(document, restorable, snapshot);
    if (failure) say(failure);
  };
  const hasDocumentWork = restorable.some((item) => item.key?.binding === "document");
  const points = hasDocumentWork && document && (
    <RecordedPoints
      document={document}
      route={route}
      address={place.historyAddress}
      snapshot={recorded}
      onRestore={
        recorded && resolveRestorableWorks(document, restorable, recorded).length > 0
          ? restore
          : undefined
      }
    />
  );
  const band = steps ? (
    document ? (
      <ShellTimelineBand
        key={document}
        document={document}
        owner={timeline.owner}
        recorded={points}
      />
    ) : (
      <span className="flex items-center gap-1 justify-self-end">
        <HistoryControls recorded={points} />
        <TimelineButtons owner={timeline.owner} />
      </span>
    )
  ) : null;

  const doc = document ?? `${route}:unbound`;
  const { selected = [], members, references = [] } = view.attention ?? {};
  const selectedAtom = useMemo(
    () => Atom.make<ReadonlySet<SubjectKey>>(() => new Set(selected)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selected.join(",")],
  );
  const pairs = references.map((r) => `${r.elementId}=${r.uniqueId ?? ""}`).join();
  const elements = useMemo(
    () => elementIndex(references),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pairs],
  );
  const observation = {
    scope: observationOf({ document, ranOn: view.ranOn, stale: view.stale }),
    ...(view.attention ? { references } : {}),
  };
  const { status } = view;
  const revisions = workSet.entries
    .filter((entry) => entry.key && entry.revision !== undefined)
    .map((entry) => `r${entry.revision}`);
  const allProblems = workSet.entries.flatMap((entry) =>
    entry.problems.map((problem) => ({
      words:
        entry === primaryWork
          ? (view.words ?? cellWords(entry.key?.route ?? route))
          : cellWords(entry.key?.route ?? route),
      problem,
    })),
  );

  return (
    <SubjectDoor.Provider value={view.subject ?? null}>
      <AttentionDocument value={doc}>
        <div ref={scope} className="flex min-h-0 flex-1 flex-col">
          {!status?.says && (
            <span
              hidden
              aria-label="Route readiness"
              data-readiness={status?.readiness ?? "ready"}
            />
          )}
          <RouteBand>
            <SituationBand
              context={
                <>
                  {steps ? <span data-revision>{revisions.join(" · ")}</span> : null}
                  {view.context}
                </>
              }
              alerts={
                status?.says ? (
                  <span
                    aria-label="Route readiness"
                    data-readiness={status.readiness ?? (status.blocked ? "blocked" : "ready")}
                    className="flex min-w-0 flex-1"
                  >
                    <OutcomeLine
                      kind={status.blocked ? "error" : "advisory"}
                      text={status.says}
                      detail={status.detail ?? undefined}
                    />
                  </span>
                ) : null
              }
              verbs={view.verbs ?? []}
              timeline={band}
            />
          </RouteBand>
          {allProblems.length > 0 && (
            <div data-unused-value className="flex max-h-24 flex-col overflow-auto px-2">
              {allProblems.map(({ words, problem }) => (
                <OutcomeLine
                  key={JSON.stringify([problem.path, problem.message])}
                  kind="advisory"
                  text={unusedValue(words, problem)}
                />
              ))}
            </div>
          )}
          <ElementIndexContext value={elements}>
            <AttentionScope doc={doc} selected={selectedAtom} members={members}>
              <NativeObservationScope value={observation}>
                <div className="flex size-full min-h-0 min-w-0 flex-1 flex-col">{view.panes}</div>
              </NativeObservationScope>
            </AttentionScope>
          </ElementIndexContext>
        </div>
      </AttentionDocument>
    </SubjectDoor.Provider>
  );
}
