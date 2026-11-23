import {
  createContext,
  createElement,
  lazy,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import type { RouteFingerprint } from "@pe/agent-contracts";
import { publicRoutes, typedWorkCells } from "../route/route-discovery";
import { routeRegistry, type WebRoute } from "../route/registry";

/**
 * Owned contribution leases (S6), the production counterpart of
 * ts/tools/kernel-tla/models/ContributionLease.tla.
 *
 * One contribution key has one shared outlet set: the executable lookup,
 * the slot outlet, the child (portal/option/pane-header) outlets, and the
 * eager discovery entry. A lease generation moves
 * pending -> loading -> active / failed -> unloading -> disposed.
 * Publish is blocked while another generation of the same key is active,
 * but allowed over an unloading predecessor, whose async teardown and
 * late cleanup are generation-fenced. Retire withdraws synchronously,
 * collapses attached children recursively, and settles exactly once with
 * an immutable verdict. Every effect presents an explicit lease handle;
 * there is no ambient registry write path, so a boundary decoder (a
 * future Pod) can be admitted through the same acquire/publish/retire
 * surface.
 */

export type SlotKind = "pane-body" | "picture" | "sheet" | "overlay";
export type LeaseState = "pending" | "loading" | "active" | "failed" | "unloading" | "disposed";
export type LeaseVerdict = "none" | "failed" | "retired";

/** A colocated typed route declaration admitted through a lease. */
export interface RouteContribution {
  readonly key: string;
  readonly module: TypedRoute;
  readonly fingerprint: RouteFingerprint;
  readonly dock: boolean;
}

/** The lease-owned snapshot consumers read; never a writable registration. */
export interface RoutePublication {
  readonly key: string;
  readonly generation: number;
  readonly state: LeaseState;
  readonly verdict: LeaseVerdict;
}

/** A retained action ref minted at publish; executed only via its lease. */
export interface BandAction {
  readonly key: string;
  readonly contribution: string;
  readonly generation: number;
}

type Withdraw = () => void;
type ActionFn = (...args: never[]) => unknown;

interface LeaseCore {
  readonly key: string;
  readonly declaration: object;
  readonly generation: number;
  state: LeaseState;
  verdict: LeaseVerdict;
  settles: number;
  loaded: boolean;
  loadPending: boolean;
  refMinted: boolean;
  pendingUnmount: boolean;
  retireEcho: boolean;
  lateEcho: boolean;
  withdraw: Withdraw | null;
  readonly kids: Map<string, (() => void) | undefined>;
  settleDisposed: () => void;
  readonly whenDisposed: Promise<void>;
  lease: ContributionLease | null;
}

interface Outlets {
  nextGen: number;
  active: LeaseCore | null;
  slotOwner: LeaseCore | null;
  eager: LeaseCore | null;
  readonly childOwners: Map<string, LeaseCore>;
}

export interface ContributionLease {
  readonly key: string;
  readonly generation: number;
  state(): LeaseState;
  verdict(): LeaseVerdict;
  publication(): RoutePublication;
  /** In-flight async load completed; fenced off once retired. */
  loaded(): void;
  /** In-flight async load failed; settles once in loading, ignored after retire. */
  fail(): void;
  /** Run the registration producer and own its withdrawal. False if refused. */
  publish(produce: () => Withdraw): boolean;
  /** Attach a child lease (portal/option/publisher/header ref). False after retire. */
  attachChild(id: string, cleanup?: () => void): boolean;
  /** Detach a child and clear its shared outlet entry in the same step. */
  detachChild(id: string): void;
  hasChild(id: string): boolean;
  ownsChildOutlet(id: string): boolean;
  /** Mint a retained action ref; only an active lease mints. */
  action(key: string, fn: (...args: never[]) => unknown): BandAction | null;
  /** Execute a retained ref iff this lease is the active generation. */
  dispatch(action: BandAction, ...args: never[]): boolean;
  retire(): void;
  retireAgain(): void;
  lateCleanup(): void;
  readonly whenDisposed: Promise<void>;
}

export interface ContributionRegistry {
  acquire(key: string, declaration: object): ContributionLease;
  executable(key: string): ContributionLease | null;
}

export function createContributionRegistry(): ContributionRegistry {
  const identity = {};
  const outlets = new Map<string, Outlets>();
  const actions = new WeakMap<BandAction, { lease: LeaseCore; fn: ActionFn }>();

  const journalOf = new Map<string, { gen: number; activeAtExec: number }>();

  type TraceAction = Extract<
    import("@pe/runtime/trace-port").RuntimeTraceEvent,
    { kind: "contribution-lease" }
  >["action"];
  const trace = (action: TraceAction, core: LeaseCore) =>
    emitRuntimeTrace(identity, (id) => ({
      kind: "contribution-lease",
      action,
      contribution: id(core.declaration),
      generation: core.generation,
    }));

  const outletFor = (key: string): Outlets => {
    let outlet = outlets.get(key);
    if (!outlet) {
      outlet = { nextGen: 1, active: null, slotOwner: null, eager: null, childOwners: new Map() };
      outlets.set(key, outlet);
    }
    return outlet;
  };

  // Generation-fenced sweep: clear each shared entry only if it still
  // names this lease, so a predecessor can never strip its successor.
  const sweep = (outlet: Outlets, core: LeaseCore) => {
    if (outlet.slotOwner === core) outlet.slotOwner = null;
    if (outlet.active === core) outlet.active = null;
    if (outlet.eager === core) outlet.eager = null;
    for (const [id, owner] of outlet.childOwners) {
      if (owner === core) outlet.childOwners.delete(id);
    }
  };

  const settle = (core: LeaseCore, verdict: Exclude<LeaseVerdict, "none">) => {
    if (core.verdict !== "none") return;
    core.verdict = verdict;
    core.settles += 1;
  };

  const collapseKids = (outlet: Outlets, core: LeaseCore) => {
    for (const [id, cleanup] of core.kids) {
      cleanup?.();
      if (outlet.childOwners.get(id) === core) outlet.childOwners.delete(id);
    }
    core.kids.clear();
  };

  const finishTeardown = (outlet: Outlets, core: LeaseCore) => {
    if (core.state !== "unloading" || !core.pendingUnmount) return;
    core.pendingUnmount = false;
    sweep(outlet, core);
    trace("teardown", core);
    core.state = "disposed";
    trace("finish-unload", core);
    core.settleDisposed();
  };

  const makeLease = (outlet: Outlets, core: LeaseCore): ContributionLease => {
    const lease: ContributionLease = {
      key: core.key,
      generation: core.generation,
      state: () => core.state,
      verdict: () => core.verdict,
      publication: () => ({
        key: core.key,
        generation: core.generation,
        state: core.state,
        verdict: core.verdict,
      }),
      loaded() {
        if (!core.loadPending) return;
        core.loadPending = false;
        if (core.state === "loading") {
          core.loaded = true;
          trace("complete-load", core);
        }
        // A completion landing after retire is fenced: it records nothing
        // and can never publish or resurrect the lease.
      },
      fail() {
        if (!core.loadPending) return;
        core.loadPending = false;
        if (core.state !== "loading") return;
        core.state = "failed";
        settle(core, "failed");
        collapseKids(outlet, core);
        core.lateEcho = true;
        trace("fail-load", core);
      },
      publish(produce) {
        if (core.state !== "loading" || !core.loaded) return false;
        if (outlet.active && outlet.active !== core) return false;
        const withdraw = produce();
        core.withdraw = withdraw;
        core.state = "active";
        core.refMinted = true;
        outlet.active = core;
        outlet.slotOwner = core;
        outlet.eager = core;
        for (const id of core.kids.keys()) outlet.childOwners.set(id, core);
        trace("publish", core);
        return true;
      },
      attachChild(id, cleanup) {
        if (core.state !== "loading" && core.state !== "active") return false;
        if (core.kids.has(id)) return false;
        core.kids.set(id, cleanup);
        if (core.state === "active") outlet.childOwners.set(id, core);
        trace("attach", core);
        return true;
      },
      detachChild(id) {
        core.kids.delete(id);
        // The detach clears the shared outlet entry in the same step;
        // dropping the ref alone leaks the outlet (Lifetime Gap 2).
        if (outlet.childOwners.get(id) === core) outlet.childOwners.delete(id);
        trace("detach", core);
      },
      hasChild: (id) => core.kids.has(id),
      ownsChildOutlet: (id) => outlet.childOwners.get(id) === core,
      action(key, fn) {
        if (core.state !== "active" || !core.refMinted) return null;
        const ref: BandAction = Object.freeze({
          key,
          contribution: core.key,
          generation: core.generation,
        });
        actions.set(ref, { lease: core, fn });
        return ref;
      },
      dispatch(ref, ...args: never[]) {
        const held = actions.get(ref);
        if (!held || held.lease !== core) return false;
        if (core.state !== "active" || outlet.active !== core) return false;
        journalOf.set(core.key, { gen: core.generation, activeAtExec: core.generation });
        trace("dispatch", core);
        held.fn(...args);
        return true;
      },
      retire() {
        if (core.state !== "active" && core.state !== "loading" && core.state !== "failed") return;
        // Synchronous withdrawal before unloading begins.
        core.withdraw?.();
        core.withdraw = null;
        sweep(outlet, core);
        collapseKids(outlet, core);
        settle(core, "retired");
        if (journalOf.get(core.key)?.gen === core.generation) journalOf.delete(core.key);
        core.state = "unloading";
        core.pendingUnmount = true;
        core.retireEcho = true;
        core.lateEcho = true;
        trace("retire", core);
        queueMicrotask(() => finishTeardown(outlet, core));
      },
      retireAgain() {
        if (!core.retireEcho) return;
        if (core.state !== "unloading" && core.state !== "disposed") return;
        core.retireEcho = false;
        trace("retire-again", core);
      },
      lateCleanup() {
        if (!core.lateEcho) return;
        if (
          core.state !== "disposed" &&
          core.state !== "failed" &&
          !(core.state === "unloading" && !core.pendingUnmount)
        )
          return;
        core.lateEcho = false;
        sweep(outlet, core);
        trace("late-cleanup", core);
      },
      whenDisposed: core.whenDisposed,
    };
    core.lease = lease;
    return lease;
  };

  return Object.freeze({
    acquire(key: string, declaration: object) {
      const outlet = outletFor(key);
      let settleDisposed = () => {};
      const whenDisposed = new Promise<void>((resolve) => {
        settleDisposed = resolve;
      });
      const core: LeaseCore = {
        key,
        declaration,
        generation: outlet.nextGen++,
        state: "loading",
        verdict: "none",
        settles: 0,
        loaded: false,
        loadPending: true,
        refMinted: false,
        pendingUnmount: false,
        retireEcho: false,
        lateEcho: false,
        withdraw: null,
        kids: new Map(),
        settleDisposed,
        whenDisposed,
        lease: null,
      };
      const lease = makeLease(outlet, core);
      trace("acquire", core);
      return lease;
    },
    executable(key: string) {
      return outlets.get(key)?.active?.lease ?? null;
    },
  });
}

/** The app's one contribution registry; builtin routes lease from it. */
export const contributionLeases = createContributionRegistry();

const HostedTypedRoute = lazy(() =>
  import("./typed-shell").then((m) => ({ default: m.HostedTypedRoute })),
);

const liveRoutes = new Map<string, { lease: ContributionLease; row: WebRoute }>();

/**
 * Admit one typed route declaration (builtin or verified Pod) through a
 * lease: the publicRoutes registration is the lease's published effect and
 * its withdrawal is owned by the lease, never discarded by the caller.
 */
export function acquireRouteContribution(row: WebRoute): ContributionLease {
  const typed = row.module;
  const key = typed.data.key;
  const lease = contributionLeases.acquire(key, row);
  lease.loaded();
  const published = lease.publish(() =>
    publicRoutes.register({
      manifest: typed.data,
      typed,
      ...(typed.spec.edits
        ? {
            work: {
              route: key,
              schema: typed.spec.edits.work.schema,
              ...(typed.spec.edits.key ? { memberKey: true as const } : {}),
              cells: typedWorkCells(typed),
              workFields: typed.data.workFields,
              admission: { routeKey: key, fingerprint: row.fingerprint },
            },
          }
        : {}),
      hosted: (props) =>
        createElement(HostedTypedRoute, { module: typed, fingerprint: row.fingerprint, ...props }),
    }),
  );
  if (!published) throw Error(`Route ${key} could not publish its contribution lease`);
  liveRoutes.set(key, { lease, row });
  return lease;
}

/** Retire one route's lease; its discovery registration withdraws with it. */
export function retireRouteContribution(key: string): void {
  liveRoutes.get(key)?.lease.retire();
}

/**
 * Attach a producer claim (route options, page palette, primary controls,
 * band host) as a child of the route's active lease, so retiring the
 * route collapses it on the same axis: the cleanup runs on collapse, and
 * the returned detach runs it never again. Returns null when the route's
 * lease is not active -- an unleased producer cannot publish. Callers keep
 * their own unmount cleanup; both paths are idempotent and fenced.
 */
export function attachLeaseChild(
  route: string,
  childId: string,
  cleanup?: () => void,
): (() => void) | null {
  const lease = liveRoutes.get(route)?.lease;
  if (!lease || lease.state() !== "active") return null;
  if (!lease.attachChild(childId, cleanup)) return null;
  return () => lease.detachChild(childId);
}

/** Register every builtin declaration; one refused builtin is logged and the rest still boot. */
export function registerBuiltinContributions(): void {
  for (const row of Object.values(routeRegistry)) {
    if (liveRoutes.get(row.key)?.lease.state() === "active") continue;
    try {
      acquireRouteContribution(row);
    } catch (error) {
      console.error("Builtin discovery refused", error);
    }
  }
}

/** The leased (executable) route row for a key, or undefined once retired. */
export const leasedRoute = (key: string): WebRoute | undefined => {
  const live = liveRoutes.get(key);
  return live && contributionLeases.executable(key) === live.lease ? live.row : undefined;
};

/** The leased (executable) route row declared at `address`, or undefined. */
export const leasedRouteAt = (address: string): WebRoute | undefined => {
  for (const { lease, row } of liveRoutes.values()) {
    if (row.module.data.address === address && lease.state() === "active") return row;
  }
  return undefined;
};

/**
 * Pane-header child outlets (formerly pane-actions): a pane body's own
 * header actions, drawn in its admitted pane header. The slot ref clears
 * its outlet entry on detach -- a null ref is a detach, never ignored --
 * so a gone pane's header node cannot outlive it. Leaf surface: route
 * bodies import PaneActions without importing the chrome.
 */
type PaneSlots = {
  nodes: Readonly<Record<string, HTMLElement>>;
  slot: (pane: string) => ReactNode;
};
const PaneSlotContext = createContext<PaneSlots | null>(null);

export function PaneActions({ pane, children }: { pane: string; children: ReactNode }) {
  const node = useContext(PaneSlotContext)?.nodes[pane];
  return node ? createPortal(children, node) : null;
}

/** The chrome's side: one provider per admitted route; `slot(pane)` goes in that pane's header. */
export function PaneActionSlots({ children }: { children: ReactNode }) {
  const [nodes, setNodes] = useState<Record<string, HTMLElement>>({});
  // Stable ref callbacks per pane: a fresh callback each render would make
  // React detach/attach on every render, and the detach's outlet removal
  // (a setState) would loop. Stable identity means null arrives only on
  // a real unmount.
  const callbacks = useRef(new Map<string, (node: HTMLElement | null) => void>());
  const refFor = (pane: string) => {
    let callback = callbacks.current.get(pane);
    if (!callback) {
      callback = (node: HTMLElement | null) => {
        setNodes((all) => {
          if (node) return all[pane] === node ? all : { ...all, [pane]: node };
          if (!(pane in all)) return all;
          const next = { ...all };
          delete next[pane];
          return next;
        });
      };
      callbacks.current.set(pane, callback);
    }
    return callback;
  };
  const slot = useCallback(
    (pane: string) => createElement("span", { className: "contents", ref: refFor(pane) }),
    [],
  );
  const value = useMemo(() => ({ nodes, slot }), [nodes, slot]);
  return createElement(PaneSlotContext.Provider, { value }, children);
}

export const usePaneActionSlot = () => useContext(PaneSlotContext)?.slot ?? (() => null);
