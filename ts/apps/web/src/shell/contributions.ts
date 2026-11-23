import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { emitRuntimeTrace } from "@pe/runtime/trace-port";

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

type LeaseState = "pending" | "loading" | "active" | "failed" | "unloading" | "disposed";
type LeaseVerdict = "none" | "failed" | "retired";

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
  readonly listeners: Set<() => void>;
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
  /** Observe lifecycle transitions (publish, fail, retire, dispose). */
  subscribe(listener: () => void): () => void;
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

  const notify = (core: LeaseCore) => {
    for (const listener of [...core.listeners]) listener();
  };

  const finishTeardown = (outlet: Outlets, core: LeaseCore) => {
    if (core.state !== "unloading" || !core.pendingUnmount) return;
    core.pendingUnmount = false;
    sweep(outlet, core);
    trace("teardown", core);
    core.state = "disposed";
    notify(core);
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
        notify(core);
        collapseKids(outlet, core);
        core.lateEcho = true;
        trace("fail-load", core);
      },
      publish(produce) {
        if (core.state !== "loading" || !core.loaded) return false;
        if (outlet.active && outlet.active !== core) return false;
        // Fence FIRST: state and shared outlets transition before the
        // producer callback runs, so a nested publish (this lease or the
        // next generation) sees an active owner and is refused instead of
        // leaving two active generations.
        core.state = "active";
        core.refMinted = true;
        outlet.active = core;
        outlet.slotOwner = core;
        outlet.eager = core;
        for (const id of core.kids.keys()) outlet.childOwners.set(id, core);
        notify(core);
        core.withdraw = produce();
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
        // Fence FIRST: capture callbacks, leave "active", clear shared
        // outlets and settle BEFORE any callback runs. A re-entrant
        // retire from inside a cleanup sees "unloading" and returns, so
        // withdrawal and child cleanups can never run twice.
        const withdraw = core.withdraw;
        core.withdraw = null;
        const kids = [...core.kids.values()];
        core.kids.clear();
        sweep(outlet, core);
        settle(core, "retired");
        if (journalOf.get(core.key)?.gen === core.generation) journalOf.delete(core.key);
        core.state = "unloading";
        core.pendingUnmount = true;
        core.retireEcho = true;
        core.lateEcho = true;
        notify(core);
        trace("retire", core);
        withdraw?.();
        for (const cleanup of kids) cleanup?.();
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
      subscribe(listener) {
        core.listeners.add(listener);
        return () => {
          core.listeners.delete(listener);
        };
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
        listeners: new Set(),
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

// Route-key -> bound lease, filled ONLY by the entry bootstrap
// (builtin-contributions.ts). This module deliberately never imports
// route/registry.ts: route bodies import this file, and pulling the eager
// closure glob into route closures makes closure hashes self-referential.
const liveRouteLeases = new Map<string, ContributionLease>();

/** Entry-only: bind a route key's current lease generation. */
export function bindRouteLease(route: string, lease: ContributionLease): void {
  liveRouteLeases.set(route, lease);
}

/** Whether a lease was ever bound for this route (vs an unleased unit-test context). */
export const routeLeaseBound = (route: string): boolean => liveRouteLeases.has(route);

/** The route's lease iff it is the active generation, else null. */
export function activeRouteLease(route: string): ContributionLease | null {
  const lease = liveRouteLeases.get(route);
  return lease?.state() === "active" ? lease : null;
}

/**
 * Attach a producer claim (route options, page palette, primary controls,
 * band host, pane-header outlet) as a child of the route's active lease,
 * so retiring the route collapses it on the same axis: the cleanup runs
 * on collapse, and the returned detach runs it never again. Returns null
 * when the route's lease is not active. Callers keep their own unmount
 * cleanup; both paths are idempotent and fenced.
 */
export function attachLeaseChild(
  route: string,
  childId: string,
  cleanup?: () => void,
): (() => void) | null {
  const lease = activeRouteLease(route);
  if (!lease || !lease.attachChild(childId, cleanup)) return null;
  return () => lease.detachChild(childId);
}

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

/**
 * The chrome's side: one provider per admitted route; `slot(pane)` goes in
 * that pane's header. With `route` given, each pane-header outlet is also
 * a child of the route's contribution lease: retiring the route clears
 * the outlet (and its portal content) even while this provider stays
 * mounted, and a real ref detach detaches from the lease too.
 */
export function PaneActionSlots({ route, children }: { route?: string; children: ReactNode }) {
  const [nodes, setNodes] = useState<Record<string, HTMLElement>>({});
  // Stable ref callbacks per pane: a fresh callback each render would make
  // React detach/attach on every render, and the detach's outlet removal
  // (a setState) would loop. Stable identity means null arrives only on
  // a real unmount.
  const callbacks = useRef(new Map<string, (node: HTMLElement | null) => void>());
  const detachers = useRef(new Map<string, () => void>());
  const removeNode = (pane: string, node: HTMLElement) =>
    setNodes((all) => {
      if (all[pane] !== node) return all;
      const next = { ...all };
      delete next[pane];
      return next;
    });
  const refFor = (pane: string) => {
    let callback = callbacks.current.get(pane);
    if (!callback) {
      callback = (node: HTMLElement | null) => {
        if (node) {
          setNodes((all) => (all[pane] === node ? all : { ...all, [pane]: node }));
          if (route && !detachers.current.has(pane)) {
            const detach = attachLeaseChild(route, `pane-header:${pane}`, () =>
              removeNode(pane, node),
            );
            if (detach) detachers.current.set(pane, detach);
          }
        } else {
          detachers.current.get(pane)?.();
          detachers.current.delete(pane);
          setNodes((all) => {
            if (!(pane in all)) return all;
            const next = { ...all };
            delete next[pane];
            return next;
          });
        }
      };
      callbacks.current.set(pane, callback);
    }
    return callback;
  };
  // refFor captures the admitted route, fixed for this provider's life.
  const slot = useCallback(
    (pane: string) => createElement("span", { className: "contents", ref: refFor(pane) }),
    [route],
  );
  const value = useMemo(() => ({ nodes, slot }), [nodes, slot]);
  return createElement(PaneSlotContext.Provider, { value }, children);
}

export const usePaneActionSlot = () => useContext(PaneSlotContext)?.slot ?? (() => null);
