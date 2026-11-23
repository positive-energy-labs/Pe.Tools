import { SheetPane } from "../route/slots/sheet/pane.tsx";
import { GoalPane } from "../route/slots/goal/pane.tsx";
import { lazy } from "react";
import { DrawingBoundary } from "@pe/web-kernel/route/draw";
import type { Goal } from "@pe/agent-contracts/slots";
import { refuse } from "../route/refusal";
import * as Atom from "effect/reactivity/Atom";
import { AttentionScope } from "@pe/web-kernel/attention";
import { elementIndex } from "@pe/web-kernel/element-index";
import { NativeObservationScope } from "@pe/web-kernel/revit/observation";
import { ValueScope } from "@pe/kit/lang/collection";
import type { DrawContext } from "@pe/web-kernel/route/typed-route";
import { gateActive } from "@pe/web-kernel/route/typed-route";
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRouter } from "@tanstack/react-router";
import { GraphLayoutView, type GraphLayoutState } from "@pe/kit";
import { Button } from "@pe/kit/lang/button";
import { PreviewAction } from "@pe/kit/lang/write-action";
import { KeyScopeHost, ScopeKeys, actionScopeKeys } from "@pe/kit/keys";
import { routeOf, routeAddress, canonicalRouteInput, type LayoutNode } from "@pe/agent-contracts";
import { targetOwner, useRouteTarget } from "../route/route-target";
import { appAtomRegistry } from "./owner";
import { admittedRouterAddress, PlaceBoundary } from "./typed-place-boundary";
import type { AdmittedPlace, PlaceInput } from "./typed-place";
import { HistoryBoundary, RecordedPoints } from "./history-rail";
import { paneFrame } from "@pe/web-kernel/route/body";
import { historyRequest, publicationPose, type HistorySnapshot } from "./history";
import { DocumentPicker } from "./document-picker";
import { ownsDocument } from "@pe/web-kernel/route/typed-route";
import { RouteVisibility } from "@pe/web-kernel/route/activity";
import { SituationBand, TimelineHead } from "./situation-band";
import { CatalogWorkReviews } from "./catalog-work-reviews";
import { readLayoutState, writeLayoutState } from "./layout-state";
import { GraphHistory } from "./graph-history";
import { PaneActions, PaneActionSlots, usePaneActionSlot } from "./pane-actions";
import { SubjectDoor } from "@pe/web-kernel/shell/subject";
import { SubjectPicker } from "./subject-picker";
import { AttentionDocument } from "@pe/kit/lang/attention";
import { Notes } from "../route/slots/findings/notes.tsx";
import { PointerCite } from "./pointer-list.tsx";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { absentLine, failureLine, retainedLine } from "./reading-line";
import { typedSubjectDoor } from "./typed-mount.ts";
import { RouteBand } from "../navigation/route-controls";
import { leasesView, useRouteViewBridge } from "../route/view-bridge";
import { createContext, useInsertionEffect, useLayoutEffect } from "react";
import { useRouteCurrent } from "@pe/web-kernel/route/activity";
import { mountTypedRoute, type TypedMount } from "./typed-mount";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import type { RouteFingerprint } from "@pe/agent-contracts";
import type { AdmittedAddressPort } from "./typed-address";
import { hostedRouteAddress, type HostedRouteProps } from "../workbench/hosted-route";

// The picture brings the 3D renderer: loaded with the first picture pane, never with the shell.
const PicturePane = lazy(() =>
  import("../route/slots/picture/pane.tsx").then((module) => ({ default: module.PicturePane })),
);

/** A typed route bypasses web admission. Only its host Work registration needs the closure stamp. */
export function TypedRouteView({
  module,
  fingerprint,
  address: supplied,
}: {
  module: TypedRoute;
  fingerprint: RouteFingerprint;
  address?: AdmittedAddressPort;
}) {
  const router = useRouter();
  const address = useMemo(
    () => supplied ?? admittedRouterAddress(router.history),
    [router, supplied],
  );
  return (
    <PlaceBoundary<{ mount: TypedMount; dispose(): void }>
      identity={module}
      path={module.data.address}
      address={address}
    >
      {(place) => (
        <HistoryBoundary address={place.address}>
          {(snapshot) => (
            <TypedPlace
              module={module}
              place={place}
              fingerprint={fingerprint}
              snapshot={snapshot}
            />
          )}
        </HistoryBoundary>
      )}
    </PlaceBoundary>
  );
}

function TypedPlace({
  module,
  place,
  fingerprint,
  snapshot,
}: {
  snapshot?: HistorySnapshot;
  module: TypedRoute;
  place: AdmittedPlace<{ mount: TypedMount; dispose(): void }>;
  fingerprint: RouteFingerprint;
}) {
  const search = useSyncExternalStore(place.address.subscribe, () =>
    place.address.read().toString(),
  );
  const addressRevision = useSyncExternalStore(place.address.subscribe, place.address.revision);
  const fixture = place.fixture,
    visible = useContext(RouteVisibility);
  const params = new URLSearchParams(search),
    compare = !!snapshot && params.get("compare") === "now";
  const history = compare ? undefined : snapshot;
  const [liveInstance] = useState(() => `${module.spec.key}:${crypto.randomUUID()}`);
  const poses =
    snapshot?.point.history.poses.filter(
      (p) =>
        p.route === module.spec.key &&
        (!params.get("atInstance") || p.instance === params.get("atInstance")),
    ) ?? [];
  const pose = poses.length === 1 ? poses[0] : undefined,
    instance = pose?.instance ?? liveInstance;
  const rawPin = params.get("target");
  const pin = rawPin;
  const needs = module.spec.needs;
  const required =
    needs === "host"
      ? pin
        ? module.spec.optionalTarget
        : undefined
      : needs === "browser"
        ? undefined
        : needs;
  const seed = useMemo(
    () =>
      history
        ? {
            target: {
              kind: "document" as const,
              key: history.point.document,
              ref: history.point.history.target,
            },
          }
        : fixture === null && required
          ? undefined
          : {},
    [history, fixture, required],
  );
  const target = useRouteTarget(
    { needs: required === "session" ? "document" : required },
    appAtomRegistry,
    seed,
    pin,
  );
  const resolved =
    needs === "browser"
      ? null
      : target.resolution.kind === "resolved"
        ? target.resolution.target
        : null;
  const ownerKnown = resolved !== null || (!target.busy && target.resolution.kind !== "checking");
  const signature = canonicalRouteInput([
    rawPin,
    resolved,
    ownerKnown,
    target.documentKey,
    history?.point.id,
    !!snapshot,
    instance,
  ]);
  const current = useRef(signature);
  current.current = signature;
  const input = useMemo<PlaceInput>(
    () => ({
      address: place.address,
      fixture,
      target: resolved,
      history,
      readOnly: !!snapshot,
      publicationInstance: instance,
      work: { address: null, open: null },
      custody: {
        current: () =>
          place.current() &&
          current.current === signature &&
          place.address.read().get("target") === rawPin,
      },
      memory: history ? () => pose?.page ?? {} : place.memory,
    }),
    [place, signature],
  );
  const [mounted, setMount] = useState<{ mount: TypedMount; input: PlaceInput } | null>(null);
  const mount = mounted?.input === input ? mounted.mount : null;
  const [problem, setProblem] = useState<string | null>(null);
  // Saved Work may be available before the inventory establishes the Page's owner.
  const owner = fixture === null && ownerKnown ? targetOwner(input, target.documentKey) : null;
  const liveDocument = input.target?.kind === "document";
  const fields = useMemo(() => [...Object.keys(module.spec.fields), "selected"], [module]);
  useEffect(() => {
    place.setVisible(visible);
    if (
      (snapshot && !pose) ||
      (needs !== "browser" && !input.target && !target.documentKey) ||
      !place.enter(owner, fields, liveDocument)
    ) {
      setMount(null);
      setProblem(null);
      return;
    }
    let state: { mount: TypedMount; input?: PlaceInput; dispose(): void };
    try {
      state = place.state(() => ({
        mount: mountTypedRoute(module, input, fingerprint),
        input,
        dispose() {
          this.mount.dispose();
        },
      }));
      if (state.input !== input) {
        state.mount.dispose();
        state.mount = mountTypedRoute(module, input, fingerprint);
        state.input = input;
      }
      setMount({ mount: state.mount, input });
      setProblem(null);
    } catch (error) {
      setMount(null);
      setProblem(String(error));
      return;
    }
    return () => state.mount.release();
  }, [module, place, input, visible, owner, fields, liveDocument]);
  useEffect(() => {
    if (visible && liveDocument && owner && mount && input.custody.current())
      place.claim(owner, addressRevision);
  }, [addressRevision, input, liveDocument, mount, owner, place, visible]);
  const lastPose = useRef("");
  useEffect(() => {
    if (!mount) return;
    const remember = () => {
      const page = mount.page.read();
      if (!history) place.remember(page);
      if (snapshot || !target.documentKey || fixture !== null || !mount.urlCurrent()) return;
      const pose = publicationPose(instance, module.spec.key, page);
      const signature = canonicalRouteInput([target.documentKey, pose]);
      window.dispatchEvent(new Event("pe:history-change"));
      // The host admits a pose only for a Page it has published (409 before that). Until a Value
      // lands, the read's own `historyPose` carries the pose; this fires again when one does.
      const { spec } = mount;
      if (
        ![spec.core, spec.subject?.read, ...Object.values(spec.panes).map((p) => p.read)].some(
          (read) => read && mount.value(read).publication,
        )
      )
        return;
      if (lastPose.current === signature) return;
      lastPose.current = signature;
      void historyRequest("", { kind: "page", document: target.documentKey, pose })
        .then(() => window.dispatchEvent(new Event("pe:history-change")))
        .catch(() => {});
    };
    remember();
    return mount.subscribe(remember);
  }, [mount, place, history, snapshot, target.documentKey, instance, fixture, module]);
  // Slice 6.1: a script awaits `[data-url-settled]` before it reads or reloads the URL. A Place
  // whose `?target` does not parse never claims it, so a re-encoded target shows here first.
  const addressStatus = useSyncExternalStore(mount?.subscribe ?? still, () => {
    if (!mount || !visible) return null;
    // A document roster can still be loading after every drawn pane and docked Pea have settled.
    if (liveDocument && mount.targetFieldsPending()) return "validating";
    return mount.urlCurrent() ? "settled" : null;
  });
  const document = (
    <DocumentPicker
      place={place}
      fields={fields}
      target={resolved}
      needs={module.spec.optionalTarget ?? needs}
      enabled={fixture === null && !snapshot && ownsDocument(module.spec)}
    />
  );
  if (snapshot && !pose)
    return (
      <p role="status">This route was never published at this point, or its Page is ambiguous</p>
    );
  // The recorded-point verbs (capture, compare, live) open from the Timeline, the topbar's history door.
  const recorded = (
    <RecordedPoints
      document={snapshot?.point.document ?? target.documentKey}
      route={module.spec.key}
      address={place.address}
      snapshot={snapshot}
      compare={compare}
    />
  );
  // Slice 6.1: a bind still in flight (the document census, or a resolved target before its mount
  // lands) reads as pending, never as "Document unavailable".
  const binding =
    !mount &&
    !problem &&
    (target.busy || target.resolution.kind === "checking" || target.resolution.kind === "resolved");
  return (
    <section
      data-findings-route={module.spec.key}
      className="flex min-h-0 flex-1 flex-col"
      aria-busy={(visible && (binding || addressStatus === "validating")) || undefined}
      data-url-settled={addressStatus === "settled" ? "" : undefined}
      data-tone={history ? "caution" : undefined}
      data-wash={history ? "" : undefined}
      aria-label={history ? "Recorded view, read-only" : undefined}
    >
      {problem ? (
        <>
          {document}
          <p role="alert">{problem}</p>
        </>
      ) : mount ? (
        <TypedChrome
          mount={mount}
          document={document}
          recorded={recorded}
          thread={params.get("thread") ?? undefined}
        />
      ) : (
        <>
          {document}
          {binding ? (
            <OutcomeLine kind="busy" label="Document" says="Finding the open document" />
          ) : (
            <p role="status">
              {target.resolution.kind === "failed"
                ? target.resolution.message
                : (target.bindingLost?.sentence ??
                  (target.several
                    ? "Several documents are open; choose one."
                    : "Document unavailable; choose an exact document again."))}
            </p>
          )}
        </>
      )}
    </section>
  );
}
export function TypedChrome({
  mount,
  document,
  recorded,
  thread,
}: {
  mount: TypedMount;
  document: ReactNode;
  recorded?: ReactNode;
  thread?: string;
}) {
  useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
  const { spec } = mount;
  const visible = useContext(RouteVisibility);
  const [panes, setPanes] = useState<GraphLayoutState>(() => readLayoutState(`route:${spec.key}`));
  const slot = usePaneActionSlot();
  const subject = useMemo(() => typedSubjectDoor(mount), [mount]);
  const codec = mount.attention;
  const currentTarget = mount.target();
  const leases = useMemo(() => leasesView(mount.data), [mount]);
  const view = (
    <PlaceView
      view={{
        route: spec.key,
        thread,
        codec,
        visible,
        surface: "route",
        page: mount.page.read(),
        context: {
          document: currentTarget?.kind === "document" ? currentTarget.ref : null,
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
  const head = (
    <SituationBand
      name={spec.name}
      context={<BandContext mount={mount} document={document} />}
      alerts={<BandAlerts mount={mount} />}
      verbs={bandVerbs(mount)}
      timeline={<BandTimeline mount={mount} recorded={recorded} />}
    />
  );
  // A route the host leases no view for publishes none, retained (chat's PlaceViews) or direct.
  const doc =
    currentTarget?.kind === "document"
      ? `${currentTarget.ref.session}/${currentTarget.ref.openId}`
      : `${spec.key}:unbound`;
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
          <RouteBand route={spec.key}>{head}</RouteBand>
          <GraphLayoutView
            layout={layout(spec.layout)}
            panes={mount.data.panes}
            verbs={mount.data.verbs}
            band={mount.data.band}
            active={(when) => subjectActive(mount, when)}
            state={{
              panes,
              onChange: (next) => {
                setPanes(next);
                writeLayoutState(`route:${spec.key}`, next);
              },
            }}
            bodies={Object.fromEntries(
              Object.entries(spec.panes).map(([id, p]) => [
                id,
                (pane) =>
                  pane(
                    mount.draw(id, (ctx) => (
                      <TypedPane mount={mount} id={id} ctx={ctx} />
                    )) as ReactNode,
                    {
                      ...paneFrame(p.body),
                      ground: p.ground,
                      actions: slot(id),
                      busy: visible && paneBusy(mount, p),
                    },
                  ),
              ]),
            )}
          />
        </KeyScopeHost>
      </AttentionDocument>
    </SubjectDoor.Provider>
  );
}
// The band head, one named piece per concern (routes CONTRACTS.md, "Band pieces"). TypedChrome composes
// them and owns nothing inside one. Each reads the mount at TypedChrome's render: TypedChrome subscribes.
/** Band context: the document, the subject, the Work revision. */
function BandContext({ mount, document }: { mount: TypedMount; document: ReactNode }) {
  const work = mount.spec.edits ? mount.work() : null;
  return (
    <>
      {document}
      <TypedSubject mount={mount} />
      {work ? <span>{`r${work.revision}`}</span> : null}
    </>
  );
}
/** Band alerts: readiness, the retained value, the problem, absent owners, reviews.
 *  A failure is a pane failure line (TypedPane), not a sentence in the Situation band (I2, 2026-11-11 caution). */
function BandAlerts({ mount }: { mount: TypedMount }) {
  const readiness = mount.readiness(),
    failure = mount.failure(),
    problem = failure ? null : mount.problem(),
    subjectNotice = mount.subjectNotice(),
    retained = retainedLine(mount.value());
  return (
    <>
      <span role="status" aria-label="Route readiness" data-readiness={readiness.kind}>
        {readiness.kind !== "ready" &&
        readiness.reason !== problem &&
        readiness.reason !== failure &&
        readiness.reason !== retained
          ? readiness.reason
          : null}
      </span>
      {retained ? <span role="status">{retained}</span> : null}
      {subjectNotice ? (
        <span role="status" aria-label="Subject limit">
          {subjectNotice}
        </span>
      ) : null}
      {problem ? <span role="alert">{problem}</span> : null}
      {mount.absentOwners().map((owner) => {
        const route = routeOf(owner);
        return (
          <span key={owner}>
            Work is absent: {route ? <a href={routeAddress(route).link()}>Start {owner}</a> : owner}
          </span>
        );
      })}
      <CatalogWorkReviews mount={mount} />
    </>
  );
}
/** Band verbs: Start, then the band's verbs. A list, not a component: the band ranks its first entry as primary. */
function bandVerbs(mount: TypedMount): ReactNode[] {
  return [
    ...(mount.startAction() ? [<TypedStart key="start" mount={mount} />] : []),
    ...mount.placement().band.map((id) => <TypedWrite key={id} mount={mount} id={id} />),
  ];
}
/** Band timeline: the Timeline head over the recorded points and the Work history. */
function BandTimeline({ mount, recorded }: { mount: TypedMount; recorded?: ReactNode }) {
  // The Timeline is a Work's history and a bound document's recorded points. A route with neither
  // (/pea: a host target, no Work) draws none, never an empty one (row 11-pea-one-band).
  if (!mount.spec.edits && mount.target()?.kind !== "document" && !mount.timeline()?.rows.length)
    return null;
  return (
    <TimelineHead
      owner={mount}
      history={
        <>
          {recorded}
          <GraphHistory owner={mount} />
        </>
      }
    />
  );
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
        {handle.failure ? <span role="alert">{handle.failure}</span> : null}
      </>
    );
  return <PreviewAction handle={handle} label={handle.label} />;
}
/** Subject discovery precedes Work selection and acquisition. */
export function TypedSubject({ mount }: { mount: TypedMount }) {
  useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
  const subject = mount.spec.subject;
  if (!subject) return null;
  // One capability has one choice path: a declared subject-list pane owns subject choice, even when hidden.
  if (Object.values(mount.spec.panes).some((pane) => pane.subjectList)) return null;
  const roster = mount.value(subject.read ?? mount.spec.core);
  if (!("value" in roster)) return absentLine(roster, `Choose ${subject.noun}`);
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
const still = () => () => {};
/** Slice 6.1: a pane says `aria-busy` while a reading it draws is pending (first read or refresh);
 *  a route never sets it. A pane with no read of its own draws the core; the subject list, the roster.
 *  A hidden Place released its reads, so it is reading nothing: its panes carry no busy (callers gate on `visible`). */
const paneBusy = (mount: TypedMount, pane: TypedMount["spec"]["panes"][string]) =>
  [pane.read ?? mount.spec.core, pane.subjectList ? mount.spec.subject?.read : undefined].some(
    (read) => !!read && ["reading", "refreshing"].includes(mount.value(read).state),
  );
function layout(node: TypedRoute["spec"]["layout"]): LayoutNode {
  return node.kind === "split"
    ? { ...node, sized: node.sized ?? "end", children: node.children.map(layout) }
    : node.kind === "gate"
      ? { ...node, child: layout(node.child) }
      : node;
}
export function TypedShell(props: Parameters<typeof TypedRouteView>[0]) {
  return (
    <PaneActionSlots>
      <TypedRouteView {...props} />
    </PaneActionSlots>
  );
}
export function HostedTypedRoute({
  module,
  fingerprint,
  ...props
}: Parameters<typeof TypedRouteView>[0] & HostedRouteProps) {
  const address = useMemo(
    () => hostedRouteAddress(module, props),
    [module, props.thread, props.target, props.work],
  );
  return props.visible ? (
    <TypedShell module={module} fingerprint={fingerprint} address={address} />
  ) : null;
}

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
  const doc = document
    ? `${document.ref.session}/${document.ref.openId}`
    : `${mount.spec.key}:unbound`;
  const selected = useMemo(
    () => Atom.make(() => new Set(bindings?.selected ?? [])),
    [bindings?.selected],
  );
  const observed = bindings?.observation ?? { scope: null, references: [] };
  const ref = observed.scope?.document;
  const scope =
    observed.scope &&
    document?.key &&
    document.fence &&
    ref?.session === document.ref.session &&
    ref.openId === document.ref.openId
      ? { ...observed.scope, act: { key: document.key, fence: document.fence } }
      : observed.scope;
  const observation = { ...observed, scope };
  // The shell overlays refreshing and stale: the body draws the held value, the shell says it is not current.
  // A pane with no read has no value of its own (ctx.value is absent) and nothing to overlay.
  const stale = ctx.value ? retainedLine(ctx.value) : null;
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
          {stale && mount.spec.panes[id]!.read !== mount.spec.core ? (
            <p role="status">{stale}</p>
          ) : null}
          {titlePane(mount.spec) === id ? (
            <PaneTitle text={mount.spec.title!(ctx)} pane={id} />
          ) : null}
          {(mount.spec.panes[id]!.read ?? mount.spec.core) === mount.spec.core && mount.failure()
            ? failureLine(mount.failure()!)
            : null}
          {kernelPane(mount, id, ctx) ?? mount.spec.panes[id]!.draw(ctx).node}
        </NativeObservationScope>
      </AttentionScope>
    </ValueScope>
  );
}

function TypedStart({ mount }: { mount: TypedMount }) {
  const action = mount.startAction();
  if (!action) return null;
  return (
    <>
      <Button
        label="Start"
        refusal={action.refusal}
        busy={action.pending}
        onClick={() => void action.run().catch(() => {})}
      >
        Start
      </Button>
      {action.refusal ? <span role="status">Start unavailable: {action.refusal}</span> : null}
      {action.failure ? <span role="alert">{action.failure}</span> : null}
    </>
  );
}

type View = Parameters<typeof useRouteViewBridge>[0];
function createViews() {
  const entries = new Map<string, { view: View; current(): boolean }>();
  const listeners = new Set<() => void>();
  let revision = 0;
  const changed = () => {
    revision++;
    for (const listener of listeners) listener();
  };
  return {
    entries,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    revision: () => revision,
    put(id: string, view: View, current: () => boolean) {
      entries.set(id, { view, current });
      changed();
    },
    remove(id: string) {
      if (entries.delete(id)) changed();
    },
  };
}
const PlaceViews = createContext<ReturnType<typeof createViews> | null>(null);
export function usePlaceViews() {
  return useMemo(createViews, []);
}
export const PlaceViewsProvider = PlaceViews.Provider;

/** The selected Place keeps its context when Activity folds its drawing and disconnects effects. */
export function PlaceView({ view }: { view: View }) {
  const views = useContext(PlaceViews);
  return views ? <RetainedView views={views} view={view} /> : <DirectView view={view} />;
}
function DirectView({ view }: { view: View }) {
  useRouteViewBridge(view);
  return null;
}
function RetainedView({ views, view }: { views: ReturnType<typeof createViews>; view: View }) {
  const id = useMemo(() => crypto.randomUUID(), []),
    current = useRouteCurrent();
  useLayoutEffect(() => {
    views.put(id, view, current);
  });
  // Insertion cleanup follows removal, whereas Activity disconnects layout/passive effects on fold.
  useInsertionEffect(
    () => () => {
      queueMicrotask(() => views.remove(id));
    },
    [views, id],
  );
  return null;
}
export function PublishedPlaceViews({ views }: { views: ReturnType<typeof createViews> }) {
  useSyncExternalStore(views.subscribe, views.revision, views.revision);
  return [...views.entries].map(([id, entry]) => (
    <PublishedView key={id} view={{ ...entry.view, thread: undefined, visible: entry.current() }} />
  ));
}
function PublishedView({ view }: { view: View }) {
  useRouteViewBridge(view);
  return null;
}

/** ADR 0035 rules 2, 3 and 8: the sheet, goal and picture slots draw here, the same way on every route, builtin or Pod. */
export function kernelPane(
  mount: TypedMount,
  id: string,
  ctx: Parameters<TypedMount["spec"]["panes"][string]["draw"]>[0],
): ReactNode | null {
  const kernel = (mount.spec.panes[id] as { kernel?: "sheet" | "goal" | "picture" }).kernel;
  if (kernel === "picture" && mount.spec.picture)
    return (
      <DrawingBoundary>
        <PicturePane
          ctx={{
            draw: ctx as never,
            slot: mount.spec.picture as never,
            name: mount.spec.name,
            subjectField: mount.spec.subject?.field,
            findings: mount.findings(),
          }}
        />
      </DrawingBoundary>
    );
  if (kernel === "sheet" && mount.spec.sheet)
    return (
      <SheetPane
        ctx={{ draw: ctx as never, slot: mount.spec.sheet, field: mount.spec.subject?.field }}
      />
    );
  if (kernel === "goal") return <GoalPane ctx={{ goal: ctx.value.value as Goal }} />;
  return null;
}

/** ADR 0035 rules 1 and 5: `title(ctx)` rides the head of the first pane, in layout order, that is not the subject list. */
const panesInOrder = (node: TypedRoute["spec"]["layout"]): string[] =>
  node.kind === "pane"
    ? [node.id]
    : node.kind === "split"
      ? node.children.flatMap(panesInOrder)
      : node.kind === "gate"
        ? panesInOrder(node.child)
        : [];
export const titlePane = (spec: TypedMount["spec"]) =>
  spec.title
    ? (panesInOrder(spec.layout).find((id) => !spec.panes[id]?.subjectList) ?? null)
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
