import { SheetPane } from "#/route/slots/sheet/pane.tsx";
import { GoalPane } from "#/route/slots/goal/pane.tsx";
import { lazy } from "react";
import { DrawingBoundary } from "@pe/web-kernel/route/draw";
import type { Goal } from "@pe/agent-contracts/slots";
import { refuse } from "#/route/refusal";
import * as Atom from "effect/reactivity/Atom";
import { AttentionScope } from "@pe/web-kernel/attention";
import { elementIndex } from "@pe/web-kernel/element-index";
import { NativeObservationScope } from "@pe/web-kernel/revit/observation";
import { ValueScope } from "@pe/kit/lang/collection";
import type { DrawContext } from "@pe/web-kernel/route/typed-route";
import { gateActive, reasonOf, visibleReads } from "@pe/web-kernel/route/typed-route";
import { useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { GraphLayoutView, reduceLayout } from "@pe/kit";
import type { PaneItem } from "@pe/kit/lang/pane-resize";
import { Button } from "@pe/kit/lang/button";
import { OutcomeDetails, OutcomeLine } from "@pe/kit/lang/outcome";
import { PopoverBoundary } from "@pe/kit/lang/popover";
import { PreviewAction } from "@pe/kit/lang/write-action";
import { KeyScopeHost, ScopeKeys, actionScopeKeys } from "@pe/kit/keys";
import {
  canonicalRouteInput,
  documentActTargetSchema,
  type DocumentKey,
  type LayoutNode,
} from "@pe/agent-contracts";
import { RouteVisibility } from "@pe/web-kernel/route/activity";
import { SituationBand, TimelineButtons } from "#/shell/situation-band";
import { CatalogWorkReviews } from "#/shell/catalog-work-reviews";
import { arrange, orderedPanes } from "./arrange";
import { useFrameSolve } from "./pose";
import { paneFrame } from "@pe/web-kernel/route/body";
import { ShellTimelineBand, HistoryControls } from "#/shell/shell-timeline";
import { PaneActions, usePaneActionSlot } from "#/shell/contributions";
import { SubjectDoor } from "@pe/web-kernel/shell/subject";
import { SubjectPicker } from "#/shell/subject-picker";
import { AttentionDocument } from "@pe/kit/lang/attention";
import { Notes } from "#/route/slots/findings/notes.tsx";
import { PointerCite } from "#/shell/pointer-list.tsx";
import { typedSubjectDoor } from "#/shell/typed-mount.ts";
import { failureLine } from "#/shell/reading-line";
import { RouteBand } from "#/navigation/route-controls";
import { leasesView } from "#/route/view-bridge";
import { PlaceView } from "#/shell/kernel-root";
import { shellSlot, type ShellSlot } from "#/shell/kernel";
import { type TypedMount } from "#/shell/typed-mount";

type SlotEntry = NonNullable<
  NonNullable<TypedMount["spec"]["panes"][string]["slots"]>["head"]
>[number];

// The picture brings the 3D renderer: loaded with the first picture pane, never with the shell.
const PicturePane = lazy(() =>
  import("../route/slots/picture/pane.tsx").then((module) => ({ default: module.PicturePane })),
);

export function TypedChrome({
  mount,
  recorded,
  timelineScope,
  thread,
  place,
}: {
  mount: TypedMount;
  recorded?: ReactNode;
  timelineScope?: { document: DocumentKey | null };
  thread?: string;
  /** The admitted Place, the pose key; a mount outside a Place keeps one pose per route. */
  place?: string;
}) {
  useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
  const { spec } = mount;
  const visible = useContext(RouteVisibility);
  const declared = useMemo(() => arrange(spec.panes), [spec.panes]);
  const active = (when: Parameters<typeof subjectActive>[1]) => subjectActive(mount, when);
  // ponytail: the reduced tree is rebuilt each render; its JSON is the memo key so the solve reruns
  // only when a gate actually opens or closes.
  const shape = JSON.stringify(reduceLayout(declared, active));
  const tree = useMemo((): LayoutNode | null => JSON.parse(shape), [shape]);
  const frame = useFrameSolve(tree, place ?? `route:${spec.key}`);
  const slot = usePaneActionSlot();
  const navigate = useNavigate();
  const router = useRouter();
  // A slot verb is one press, run as the band runs it. A link is an anchor to its address; a plain
  // press moves there in place and leaves every pane as it was, except the one it `reveals`.
  const item = (entry: SlotEntry): PaneItem => {
    if (typeof entry !== "string")
      return {
        label: entry.label,
        icon: entry.icon,
        href: router.buildLocation(entry.to).href,
        press: () => void navigate(entry.to),
        reveals: entry.reveals,
      };
    const handle = mount.verb(entry);
    // route() refuses a reviewed verb in a slot, so a slot verb is always one press.
    if (!("run" in handle)) throw Error(`Route ${spec.key}: slot verb "${entry}" has a review`);
    return {
      label: handle.label,
      refusal: handle.refusal,
      busy: handle.pending,
      press: async () => void (await handle.run()),
    };
  };
  const slots = Object.fromEntries(
    Object.entries(spec.panes).map(([id, p]) => [
      id,
      { head: p.slots?.head?.map(item), foot: p.slots?.foot?.map(item) },
    ]),
  );
  const subject = useMemo(() => typedSubjectDoor(mount), [mount]);
  const codec = mount.attention;
  const currentTarget = mount.target();
  const timelineDocument =
    timelineScope?.document ?? (currentTarget?.kind === "document" ? currentTarget.key : null);
  const leases = useMemo(() => leasesView(mount.data), [mount]);
  const view = (
    <PlaceView
      view={{
        route: spec.key,
        thread,
        codec,
        visible,
        surface: "route",
        verbs: mount.placement().band.map((id) => {
          const handle = mount.verb(id);
          return {
            id,
            label: handle.label,
            refusal: handle.refusal ?? (handle.pending ? "Action is pending" : null),
            open: () => {
              void ("run" in handle ? handle.run() : handle.plan()).catch(() => {});
            },
          };
        }),
        page: mount.page.read(),
        context: {
          document: currentTarget?.kind === "document" ? currentTarget.key : null,
          work: mount.work()?.handle.key ?? null,
        },
        facts: {},
        apply: (patch) => {
          if (!mount.available())
            return {
              ok: false,
              refusal: refuse("not-ready", "Reveal this Place before changing its Page"),
            };
          mount.move(patch as Record<string, unknown>, "push");
          return {
            ok: true,
            moved: true,
            receipt: {
              current: () => visible,
              rendered: (page) =>
                canonicalRouteInput(page) === canonicalRouteInput(mount.page.read()),
            },
          };
        },
      }}
    />
  );
  const status = bandStatus(mount, frame.solution.folded);
  const verbs = bandVerbs(mount);
  const timeline =
    visible &&
    (timelineDocument ? (
      <ShellTimelineBand
        key={timelineDocument}
        document={timelineDocument}
        owner={mount}
        recorded={recorded}
      />
    ) : spec.edits || currentTarget?.kind === "document" ? (
      <>
        <TimelineButtons owner={mount} />
        <HistoryControls owner={mount} document={null} recorded={recorded} />
      </>
    ) : null);
  // A route without a host view lease publishes nothing.
  const doc =
    (currentTarget?.kind === "document" ? currentTarget.key : null) ?? `${spec.key}:unbound`;
  return (
    <SubjectDoor.Provider value={subject}>
      <AttentionDocument value={doc}>
        {leases ? view : null}
        <KeyScopeHost
          id={`route:${spec.key}`}
          hidden={!visible}
          className="flex min-h-0 flex-1 flex-col"
        >
          {visible ? <Notes key={doc} mount={mount} /> : null}
          {visible ? (
            <PointerCite route={spec.key} thread={thread} fields={spec.fields} doc={doc} />
          ) : null}
          <ScopeKeys
            keys={actionScopeKeys(
              (["undo", "redo"] as const).map((direction) => ({
                id: `work.${direction}`,
                label: direction,
                bindings: direction === "undo" ? ["Mod+Z"] : ["Mod+Shift+Z", "Mod+Y"],
                options: { ignoreInputs: true },
                invoke: () => {
                  if (visible) void mount.stepTimeline(direction);
                },
              })),
            )}
          />
          {!status.says && (
            <span hidden aria-label="Route readiness" data-readiness={status.kind} />
          )}
          <RouteBand route={spec.key}>
            <PopoverBoundary value={frame.host}>
              <div className="min-w-0 [&>[data-slot=situation-band]]:flex-wrap [&_[data-slot=situation-alerts]]:min-w-0 [&_[data-slot=shell-timeline]]:min-w-min [&_[data-slot=shell-timeline-controls]]:shrink-0">
                <SituationBand
                  context={<BandContext mount={mount} />}
                  alerts={<BandAlerts mount={mount} status={status} />}
                  verbs={verbs}
                  timeline={timeline}
                />
              </div>
            </PopoverBoundary>
          </RouteBand>
          <div ref={frame.host} className="flex size-full min-h-0 min-w-0 flex-1 flex-col">
            <GraphLayoutView
              layout={declared}
              panes={mount.data.panes}
              verbs={mount.data.verbs}
              band={mount.data.band}
              active={active}
              frame={frame}
              slots={slots}
              bodies={Object.fromEntries(
                Object.entries(spec.panes).map(([id, p]) => [
                  id,
                  (pane) => {
                    const core = spec.core && p.read === spec.core ? mount.value(spec.core) : null;
                    const workFailed = id === status.corePane ? status.workFailure : null;
                    // 5fde6a90 repeated the refusal in every pane. One cause can starve several
                    // panes, so each still gets a line and only the core pane explains the cause.
                    const waitingOnCore = core?.state === "refused" && id !== status.corePane;
                    let body: ReactNode;
                    if (waitingOnCore) {
                      body = (
                        <div data-reading="refused">
                          <OutcomeLine kind="advisory" label={`Waiting on ${spec.name}.`} />
                        </div>
                      );
                    } else if (workFailed && core && !("value" in core)) {
                      body = null;
                    } else {
                      body = mount.draw(id, (ctx) => (
                        <TypedPane mount={mount} id={id} ctx={ctx} />
                      )) as ReactNode;
                    }
                    return pane(
                      workFailed ? (
                        <>
                          {failureLine(workFailed.label, workFailed.detail)}
                          {body}
                        </>
                      ) : (
                        body
                      ),
                      {
                        ...paneFrame(p.body),
                        ground: p.ground,
                        actions: slot(id),
                        busy: visible && paneBusy(mount, p),
                      },
                    );
                  },
                ]),
              )}
            />
          </div>
        </KeyScopeHost>
      </AttentionDocument>
    </SubjectDoor.Provider>
  );
}
// The band head, one named piece per concern (routes CONTRACTS.md, "Band pieces"). TypedChrome composes
// them and owns nothing inside one. Each reads the mount at TypedChrome's render: TypedChrome subscribes.
/** The Work revision and route-owned context. */
function BandContext({ mount }: { mount: TypedMount }) {
  const work = mount.spec.edits ? mount.work() : null;
  return (
    <>
      <TypedSubject mount={mount} />
      {work ? <span>{`r${work.revision}`}</span> : null}
    </>
  );
}
type BandMount = Pick<
  TypedMount,
  "spec" | "value" | "readiness" | "failure" | "problem" | "subjectNotice"
> & {
  page: Pick<TypedMount["page"], "read">;
  owner(): { absent: boolean } | undefined;
};

/** Place Work failures and core refusals on the first visible core pane, with the band as fallback. */
export function bandStatus(mount: BandMount, folded: readonly string[]) {
  const { spec } = mount;
  const page = mount.page.read();
  const readiness = mount.readiness();
  const reads = [...visibleReads(spec, page)].map((read) => mount.value(read));
  const refused = reads.some((read) => read.state === "refused");
  const stale = reads.some((read) => read.state === "stale");
  const refreshing = reads.some((read) => read.state === "refreshing");
  const reading = reads.some((read) => read.state === "reading");
  const failure = mount.failure();
  const problem = mount.problem();
  const subjectNotice = mount.subjectNotice();
  const reason = readiness.kind === "ready" ? null : readiness.reason;
  const detail = [
    ...new Set([
      failure,
      problem,
      reason,
      ...reads.filter((read) => "reason" in read).map(reasonOf),
    ]),
  ]
    .filter(Boolean)
    .join("\n");
  const blocked = !!failure || refused || stale || readiness.kind === "blocked";
  const visiblePanes = orderedPanes(spec.panes).filter(
    ([id, pane]) =>
      !folded.includes(id) && (!pane.when || gateActive(pane.when, page, spec.subject?.field)),
  );
  const corePane = visiblePanes.find(([, pane]) => spec.core && pane.read === spec.core)?.[0];
  const hasPaneData = visiblePanes.some(([, pane]) => {
    const read = pane.read ?? spec.core;
    return read && "value" in mount.value(read);
  });
  const pea = spec.key === "chat";
  const name = spec.name;
  const workFailure = failure
    ? {
        label: visiblePanes.some(([, pane]) => pane.read && "value" in mount.value(pane.read))
          ? `${name} couldn’t load saved changes. Editing is unavailable.`
          : `${name} couldn’t load saved changes.`,
        detail: failure,
      }
    : null;
  const coreReading = spec.core ? mount.value(spec.core) : null;
  const coreRefusal = coreReading?.state === "refused" ? reasonOf(coreReading) : null;
  const placement = { kind: readiness.kind, corePane, workFailure, subjectNotice };
  let says: string | null = null;
  if (workFailure || coreRefusal) {
    if (corePane) return { ...placement, says, blocked: true, detail: null };
    if (workFailure)
      return { ...placement, says: workFailure.label, blocked: true, detail: workFailure.detail };
  }
  if (refused || coreRefusal)
    says = pea
      ? "Pea couldn’t load connection information."
      : hasPaneData
        ? `Some information for ${name} didn’t load.`
        : `${name} couldn’t load the information it needs.`;
  else if (stale)
    says = pea
      ? "Pea’s connection information may be out of date."
      : hasPaneData
        ? `Some information for ${name} may be out of date.`
        : `${name} couldn’t confirm that its information is current.`;
  else if (readiness.kind === "pending" && readiness.holder) says = readiness.holder;
  else if (refreshing)
    says = pea
      ? "Pea is waiting for updated connection information."
      : `${name} is waiting for updated results.`;
  else if (reading)
    says = pea
      ? "Pea is loading connection information…"
      : hasPaneData
        ? `${name} is loading more information…`
        : `Loading ${name}…`;
  else if (readiness.kind === "pending")
    says = hasPaneData ? `${name} is getting ready…` : `Opening ${name}…`;
  else if (readiness.kind === "blocked") says = `${name} is unavailable.`;
  else if (mount.owner()?.absent) says = "There are no saved changes yet.";
  else if (problem) says = `Editing is unavailable in ${name}.`;
  return {
    ...placement,
    says,
    blocked: blocked || !!coreRefusal,
    detail:
      coreRefusal ??
      (blocked || (problem && readiness.kind === "ready" && !mount.owner()?.absent)
        ? detail
        : null),
  };
}

function BandAlerts({
  mount,
  status,
}: {
  mount: TypedMount;
  status: ReturnType<typeof bandStatus>;
}) {
  return (
    <>
      {status.says && (
        <div className="min-w-0 whitespace-normal wrap-anywhere">
          <span
            role={status.blocked ? "alert" : "status"}
            aria-label="Route readiness"
            data-readiness={status.kind}
          >
            {status.says}
          </span>
          <OutcomeDetails detail={status.detail} />
        </div>
      )}
      {status.subjectNotice ? (
        <span role="status" aria-label="Subject limit">
          {status.subjectNotice}
        </span>
      ) : null}
      <CatalogWorkReviews mount={mount} />
    </>
  );
}
/** Band verbs: Start, then the band's verbs. A list, not a component: the band ranks its first entry as primary. */
function bandVerbs(mount: TypedMount): ReactNode[] {
  return [...mount.placement().band.map((id) => <TypedWrite key={id} mount={mount} id={id} />)];
}
/** The layout's `subject` gate: open when the Page holds a subject. */
const subjectActive = (mount: TypedMount, when: string | import("@pe/agent-contracts").GateWhen) =>
  gateActive(when, mount.page.read(), mount.spec.subject?.field);
export function TypedWrite({ mount, id }: { mount: TypedMount; id: string }) {
  const handle = mount.verb(id);
  // Review follows the plan: a handle with one is planned and applied, any other is one press.
  if ("run" in handle)
    return (
      <>
        <Button
          label={handle.label}
          refusal={handle.refusal}
          busy={handle.pending}
          onClick={() => void handle.run().catch(() => {})}
        >
          {handle.label}
        </Button>
        {handle.failure ? (
          <div>
            <span role="alert">The action didn’t finish.</span>
            <OutcomeDetails detail={handle.failure} />
          </div>
        ) : null}
      </>
    );
  return <PreviewAction handle={handle} label={handle.label} />;
}
/** Subject discovery precedes Work selection and acquisition. */
function TypedSubject({ mount }: { mount: TypedMount }) {
  useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
  const subject = mount.spec.subject;
  if (!subject) return null;
  // One capability has one choice path: a declared subject-list pane owns subject choice, even when hidden.
  if (Object.values(mount.spec.panes).some((pane) => pane.subjectList)) return null;
  const roster = mount.value(subject.read ?? mount.spec.core);
  if (!("value" in roster)) return null;
  return (
    <SubjectPicker
      data={mount.data}
      single={subject.multiple === false}
      mount={{
        picker: () => subject.options(roster.value),
        page: mount.page,
        controls: { subject: mount.page.subject },
      }}
    />
  );
}
/** Slice 6.1: a pane says `aria-busy` while a reading it draws is pending (first read or refresh);
 *  a route never sets it. A pane with no read of its own draws the core; the subject list, the roster.
 *  A hidden Place released its reads, so it is reading nothing: its panes carry no busy (callers gate on `visible`). */
const paneBusy = (mount: TypedMount, pane: TypedMount["spec"]["panes"][string]) =>
  [pane.read ?? mount.spec.core, pane.subjectList ? mount.spec.subject?.read : undefined].some(
    (read) => !!read && ["reading", "refreshing"].includes(mount.value(read).state),
  );

/** One pane as the shell draws it: the route's bindings as its attention scope, then the kernel's slot pane or the route's body. */
export function TypedPane({
  mount,
  id,
  ctx,
}: {
  mount: TypedMount;
  id: string;
  ctx: DrawContext<any, any, any, any>;
}) {
  const bindings = mount.spec.panes[id]!.bindings?.(ctx);
  const document = ctx.target?.kind === "document" ? ctx.target : null;
  const doc = document?.key ?? `${mount.spec.key}:unbound`;
  const selected = useMemo(
    () => Atom.make(() => new Set(bindings?.selected ?? [])),
    [bindings?.selected],
  );
  const observed = bindings?.observation ?? { scope: null, references: [] };
  // The Place's target is the act; an observation of that same document may act on it.
  const act = documentActTargetSchema.safeParse({
    key: document?.key,
    fence: document && "fence" in document ? document.fence : undefined,
  }).data;
  const scope =
    observed.scope && act && observed.scope.document === act.key
      ? { ...observed.scope, act }
      : observed.scope;
  const observation = { ...observed, scope };
  // The tool reports freshness. A held value still draws, with native observation disabled.
  const stale = ctx.value?.state === "refreshing" || ctx.value?.state === "stale";
  const paneContext: typeof ctx = {
    ...ctx,
    absent: (state: Parameters<typeof ctx.absent>[0]) =>
      state.state === "not-yet-run" ? ctx.absent(state) : null,
  };
  // Bindings rebuild their references every render; the index changes only when the pairs do.
  const refs = (observation.references ?? []) as readonly {
    elementId: number;
    uniqueId?: string | null;
  }[];
  const pairs = refs.map((r) => `${r.elementId}=${r.uniqueId ?? ""}`).join();
  const elements = useMemo(() => elementIndex(refs), [pairs]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <ValueScope value={ctx.value}>
      <AttentionScope doc={doc} selected={selected} members={bindings?.members} elements={elements}>
        <NativeObservationScope value={stale ? { ...observation, scope: null } : observation}>
          {titlePane(mount.spec) === id ? (
            <PaneTitle text={mount.spec.title!(ctx)} pane={id} />
          ) : null}
          {kernelPane(mount, id, paneContext) ?? mount.spec.panes[id]!.draw(paneContext).node}
        </NativeObservationScope>
      </AttentionScope>
    </ValueScope>
  );
}

/** ADR 0035 rules 2, 3 and 8: the sheet, goal and picture slots draw here, the same way on every route, builtin or Pod. */
export function kernelPane(
  mount: TypedMount,
  id: string,
  ctx: Parameters<TypedMount["spec"]["panes"][string]["draw"]>[0],
): ReactNode | null {
  return contributionSlot(mount, id, ctx)?.body ?? null;
}

function contributionSlot(
  mount: TypedMount,
  id: string,
  ctx: Parameters<TypedMount["spec"]["panes"][string]["draw"]>[0],
): ShellSlot<ReactNode> | null {
  const kernel = (mount.spec.panes[id] as { kernel?: "sheet" | "goal" | "picture" }).kernel;
  if (kernel === "picture" && mount.spec.picture)
    return shellSlot(
      "picture",
      <DrawingBoundary>
        <PicturePane
          ctx={{
            draw: ctx as never,
            slot: mount.spec.picture as never,
            name: mount.spec.name,
            compareDigests: mount.spec.key === "fans" || mount.spec.key === "duct-systems",
            subjectField: mount.spec.subject?.field,
            findings: mount.findings(),
          }}
        />
      </DrawingBoundary>,
    );
  if (kernel === "sheet" && mount.spec.sheet)
    return shellSlot(
      "sheet",
      <SheetPane
        ctx={{ draw: ctx as never, slot: mount.spec.sheet, field: mount.spec.subject?.field }}
      />,
    );
  if (kernel === "goal")
    return shellSlot("pane-body", <GoalPane ctx={{ goal: ctx.value.value as Goal }} />);
  return null;
}

/** ADR 0035 rules 1 and 5: `title(ctx)` rides the head of the first pane, in layout order, that is not the subject list. */
export const titlePane = (spec: TypedMount["spec"]) =>
  spec.title
    ? (orderedPanes(spec.panes).find(([id]) => !spec.panes[id]?.subjectList)?.[0] ?? null)
    : null;
function PaneTitle({ text, pane }: { text: string | null; pane: string }) {
  return text ? (
    <PaneActions pane={pane}>
      <span data-slot="pane-subject" className="min-w-0 truncate">
        {text}
      </span>
    </PaneActions>
  ) : null;
}
