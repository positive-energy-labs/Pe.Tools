import * as Atom from "effect/reactivity/Atom";
import { useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  type JsonValue,
  type PicturePage,
  type RanOn,
  type ReadingState,
  type RouteKey,
  type RouteStatePatch,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { subjectRefCodeSchema, type SubjectRefCode } from "@pe/host-contracts/agent/subject-ref";
import {
  AttentionDocument,
  AttentionScope,
  type Members,
  type SubjectKey,
} from "@pe/web-kernel/attention";
import { ElementIndexContext, elementIndex } from "@pe/web-kernel/element-index";
import { NativeObservationScope, observationOf } from "@pe/web-kernel/revit/observation";
import { RouteVisibility } from "@pe/web-kernel/shell/activity";
import { SubjectDoor, type AdmittedSubject } from "@pe/web-kernel/shell/subject";
import { OutcomeLine, press, useKeys } from "@pe/ui/write";
import { usePlace } from "#/frame/navigation";
import { RouteBand } from "#/navigation/route-controls";
import { workCellAt } from "./cell-handle";
import type { HistorySnapshot } from "./history";
import { HistoryBoundary, RecordedPoints } from "./history-rail";
import { HistoryControls, ShellTimelineBand } from "./shell-timeline";
import { SituationBand, TimelineButtons } from "./situation-band";
import type { ReadResult } from "./use-read";
import { useWorkTimeline } from "./use-timeline";
import { useWork, type WorkBinding, type WorkOutcome } from "./use-work";

type Place<R extends RouteKey> = ReturnType<typeof usePlace<R>>;
type Doc = z.ZodType<Record<string, unknown>>;

/** A route's Work: its document's schema and how History names its edits. */
export interface RouteWork<R extends RouteKey, S extends Doc> {
  readonly schema: S;
  readonly restoreLabel: string;
  readonly describeEdit?: (history: unknown) => { readonly label?: string } | undefined;
  /** Where the Work lives when the Place does not say: a Pod member's file. */
  readonly bind?: (page: Place<R>["page"]) => WorkBinding;
}

/** What `<WorkRoute>` hands a route's screen: its Place, its Work, and the doors onto both. */
export interface WorkSurface<R extends RouteKey, S extends Doc = Doc> {
  readonly place: Place<R>;
  readonly work: ReturnType<typeof useWork<S>>;
  readonly workState: ReadingState<z.output<S>>;
  /** Why this view writes nothing: a recorded snapshot is read-only. */
  readonly readOnly: string | null;
  /** Why a native write is refused before it is planned. */
  readonly writeRefusal: string | null;
  readonly notice: string | null;
  readonly say: (notice: string | null) => void;
  readonly onWorkOutcome: (outcome: WorkOutcome) => void;
  readonly patchWork: (
    patches: readonly RouteStatePatch[],
    history?: unknown,
  ) => Promise<{ readonly code?: string; readonly message: string } | null>;
  readonly cellAt: (path: readonly [string, ...string[]]) => ReturnType<typeof workCellAt>;
  /** The band's status from the Work and the route's primary read. */
  readonly statusOf: (
    primary: Pick<ReadResult<unknown>, "error" | "status" | "data">,
    loading: string,
  ) => NonNullable<WorkView["status"]>;
}

/** What a route's screen answers: its panes as plain JSX, and what the frame says around them. */
export interface WorkView {
  /**
   * What the displayed read ran on: the only source of the native observation fence. A view that
   * names none offers no Select or Selection Box.
   */
  readonly ranOn?: RanOn | null;
  /** The displayed read is being replaced; its observation is withdrawn meanwhile. */
  readonly stale?: boolean;
  /** The Works the displayed reads took: the Timeline steps them beside the route's own. */
  readonly works?: readonly WorkKey[];
  readonly context?: ReactNode;
  readonly status?: {
    readonly says: string | null;
    readonly blocked?: boolean;
    readonly detail?: string | null;
    readonly readiness?: "ready" | "pending" | "blocked";
  };
  readonly verbs?: readonly ReactNode[];
  /** The subject the panes may open and close (`openSet`). */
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

/**
 * The door onto a Place's subject field: every pick is one field move, no pane keeps its own. An
 * id that is no subject code is dropped here, as the host would refuse the field that held it.
 */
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
/** A picture's page over a Place: its pose fields, and the first selected subject. */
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

/** Strip host-stamped cell fields (`edit.by`/`at`/`base`, `invalid`) before re-applying recorded Work. */
function stripWorkStamps(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => stripWorkStamps(item));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "invalid") continue;
    if (parentKey === "edit" && (key === "by" || key === "at" || key === "base")) continue;
    out[key] = stripWorkStamps(child, key);
  }
  return out;
}

const noWork = z.record(z.string(), z.unknown());

/**
 * The owner of a Work route (ADR 0071): its Place, its Work, the Timeline with shared undo and
 * redo, the recorded history, and the native observation fence of what it displays. The route
 * supplies `screen`, a hook that reads what it shows and answers its panes as plain JSX.
 */
export function WorkRoute<R extends RouteKey, S extends Doc = Doc>(props: {
  readonly route: R;
  readonly work?: RouteWork<R, S>;
  readonly screen: (surface: WorkSurface<R, S>) => WorkView;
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

function Owner<R extends RouteKey, S extends Doc>({
  route,
  work: tool,
  screen,
  place,
  recorded,
}: {
  readonly route: R;
  readonly work?: RouteWork<R, S>;
  readonly screen: (surface: WorkSurface<R, S>) => WorkView;
  readonly place: Place<R>;
  readonly recorded?: HistorySnapshot;
}) {
  const visible = useContext(RouteVisibility);
  const scope = useRef<HTMLDivElement>(null);
  const [notice, say] = useState<string | null>(null);
  const onWorkOutcome = (outcome: WorkOutcome) => say(outcome.ok ? null : outcome.error);
  const { document } = place;

  const binding = !tool ? null : tool.bind ? tool.bind(place.page) : place.workBinding;
  const work = useWork(binding, { route, schema: tool?.schema ?? noWork });
  const works = useMemo(() => (work.key ? [work.key] : []), [work.key]);
  const readOnly = recorded ? "Recorded snapshot is read-only" : null;

  const surface: WorkSurface<R, S> = {
    place,
    // With no declared Work the binding is null and the Work stays closed.
    work: work as ReturnType<typeof useWork<S>>,
    readOnly,
    writeRefusal: readOnly ?? (place.target ? null : "Open a Revit project document"),
    notice,
    say,
    onWorkOutcome,
    workState: work.error
      ? { state: "refused", reason: work.error }
      : work.doc === undefined
        ? { state: "reading" }
        : readOnly
          ? { state: "refused", reason: readOnly }
          : { state: "ready", value: work.doc as never },
    patchWork: async (patches, history) => {
      if (readOnly) return { code: "refused", message: readOnly };
      const meta = z.json().safeParse(history).data;
      const label =
        (history === undefined ? undefined : tool?.describeEdit?.(history)?.label) ??
        z.object({ label: z.string() }).safeParse(history).data?.label;
      const outcome = await work.apply(patches, {
        ...(label ? { label } : {}),
        ...(meta !== undefined && history !== undefined ? { meta } : {}),
      });
      onWorkOutcome(outcome);
      return outcome.ok
        ? null
        : { code: outcome.stale ? "stale_revision" : "refused", message: outcome.error };
    },
    cellAt: (path) => workCellAt(work, path, { readOnly, onOutcome: onWorkOutcome }),
    statusOf: (primary, loading) => ({
      says:
        notice ??
        work.error ??
        primary.error ??
        (primary.status === "loading" && !primary.data ? loading : null),
      blocked: Boolean(notice || work.error || primary.error),
      detail: notice ?? work.error ?? primary.error ?? null,
      readiness:
        work.error || primary.error
          ? "blocked"
          : work.loading || primary.status === "loading"
            ? "pending"
            : "ready",
    }),
  };
  const view = screen(surface);

  const timelineWorks = useMemo(() => [...works, ...(view.works ?? [])], [works, view.works]);
  const timeline = useWorkTimeline({
    works: timelineWorks,
    document,
    route,
    work: work.key ? work : null,
    readOnly: Boolean(recorded),
  });
  const steps = Boolean(tool || view.works);
  // The key presses the band's command, so it shows the same busy and outcome as the button.
  const step = (direction: "undo" | "redo") => () => void press(`--pe.work.${direction}`, "human");
  useKeys(
    [
      { chord: "Mod+Z", label: "undo", run: step("undo") },
      { chord: "Mod+Shift+Z", label: "redo", run: step("redo") },
      { chord: "Mod+Y", label: "redo", run: step("redo") },
    ],
    scope,
    { enabled: visible && steps },
  );

  const matchesRecordedWork = (snapshot: HistorySnapshot) =>
    Boolean(
      document &&
      snapshot.point.document === document &&
      work.key?.binding === "document" &&
      work.key.route === route &&
      work.key.target === document &&
      snapshot.work.some(
        (entry) =>
          entry.handle.key.binding === "document" &&
          entry.handle.key.route === route &&
          entry.handle.key.target === document,
      ),
    );

  const restore = async (snapshot: HistorySnapshot) => {
    if (!document || snapshot.point.document !== document) {
      say("Cannot restore: checkpoint belongs to a different document");
      return;
    }
    if (
      !work.key ||
      work.key.binding !== "document" ||
      work.key.route !== route ||
      work.key.target !== document
    ) {
      say("Cannot restore: live Work binding does not match this checkpoint");
      return;
    }
    const saved = snapshot.work.find(
      (entry) =>
        entry.handle.key.binding === "document" &&
        entry.handle.key.route === route &&
        entry.handle.key.target === document,
    );
    if (!saved) {
      say("Cannot restore: checkpoint holds no Work for this route and document");
      return;
    }
    const parsed = tool?.schema.safeParse(saved.doc);
    if (!parsed?.success) {
      say("Cannot restore: recorded Work does not match the current schema");
      return;
    }
    const patches = Object.entries(parsed.data).flatMap(([key, value]): RouteStatePatch[] => {
      if (OBSERVED_WORK_KEYS.has(key)) return [];
      const json = z.json().safeParse(stripWorkStamps(value, key));
      return json.success ? [{ path: [key], value: json.data satisfies JsonValue }] : [];
    });
    const outcome = await work.restore(patches, {
      pointId: snapshot.point.id,
      label: tool?.restoreLabel,
    });
    if (!outcome.ok) say(outcome.error);
  };
  // Recorded points are a document Work's history; a file's Work has none.
  const points = binding && "target" in binding && (
    <RecordedPoints
      document={document}
      route={route}
      address={place.historyAddress}
      snapshot={recorded}
      compare={place.compare}
      onRestore={recorded && matchesRecordedWork(recorded) ? restore : undefined}
    />
  );
  const band =
    visible && steps ? (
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
  // The fence is the displayed read's own (`ranOn`), never the document list's opening of now.
  const observation = {
    scope: observationOf({ document, ranOn: view.ranOn, stale: view.stale }),
    ...(view.attention ? { references } : {}),
  };
  const { status } = view;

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
                  {/* A Work route reserves its revision before the Work arrives, so no track moves;
                      it leads, so a long context is what the band cuts. */}
                  {steps ? (
                    <span data-revision>
                      {work.revision === undefined ? "" : `r${work.revision}`}
                    </span>
                  ) : null}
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
