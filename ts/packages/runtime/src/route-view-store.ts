import {
  agentFields,
  routeAddress,
  viewRoute,
  type AdmittedListing,
  type RouteFacing,
  type RouteView,
  type RouteViewMount,
  type RouteViewOpenIntent,
} from "@pe/agent-contracts";

type Snapshot = Readonly<RouteView & { revision: number }>;
type Mount = { snapshot: Snapshot; seen: number };
const MAX_AGE_MS = 15_000;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

class MountIndex {
  private readonly records: ReadonlyMap<string, Mount>;
  constructor(records: ReadonlyMap<string, Mount>) {
    this.records = records;
  }

  get(instance: string) {
    const mount = this.records.get(instance);
    return mount && Date.now() - mount.seen < MAX_AGE_MS ? mount.snapshot : null;
  }

  select(thread: string, route: string, instance?: string) {
    if (instance) {
      const view = this.get(instance);
      return view?.thread === thread && view.route === route ? view : null;
    }
    const views = [...this.records.keys()].flatMap((key) => {
      const view = this.get(key);
      return view?.thread === thread && view.route === route ? [view] : [];
    });
    return views.length === 1
      ? views[0]
      : {
          ok: false,
          error: views.length
            ? `ambiguous mounted ${route} views`
            : `no mounted ${route} view; route:${route}.set opens and sets its Place with no window`,
          instances: views.map((view) => view.instance),
        };
  }
}

export class ViewDeliveryBroker {
  private readonly records = new Map<string, Mount>();
  readonly mounts = new MountIndex(this.records);
  private readonly listeners = new Set<(intent: RouteViewOpenIntent) => void>();

  private readonly registered: () => readonly AdmittedListing[];
  constructor(registered: () => readonly AdmittedListing[] = () => []) {
    this.registered = registered;
  }

  admission(route: string) {
    return viewRoute(route, this.registered().find((each) => each.key === route) ?? null);
  }

  leasesView(route: string) {
    return this.admission(route) !== null;
  }

  mount(view: RouteViewMount): Snapshot {
    for (const instance of this.records.keys()) {
      if (!this.mounts.get(instance)) this.release(instance);
    }
    this.release(view.instance);
    const snapshot = Object.freeze({
      ...structuredClone(view),
      mountEpoch: crypto.randomUUID(),
      revision: 1,
    });
    this.records.set(view.instance, { snapshot, seen: Date.now() });
    return snapshot;
  }

  publish(view: RouteView) {
    const current = this.mounts.get(view.instance);
    if (!current) return { ok: false, expired: true, error: "view mount expired" } as const;
    const { revision, ...previous } = current;
    if (
      previous.mountEpoch !== view.mountEpoch ||
      previous.route !== view.route ||
      previous.thread !== view.thread ||
      previous.surface !== view.surface
    )
      return { ok: false, expired: false, error: "stale view mount" } as const;
    const snapshot = Object.freeze({
      ...structuredClone(view),
      revision: same(previous, view) ? revision : revision + 1,
    });
    this.records.set(view.instance, { snapshot, seen: Date.now() });
    return snapshot;
  }

  remove(route: string, instance: string, mountEpoch: string | null) {
    const view = this.records.get(instance)?.snapshot;
    if (view?.route !== route || view.mountEpoch !== mountEpoch) return false;
    this.release(instance);
    return true;
  }

  private release(instance: string) {
    this.records.delete(instance);
  }

  /** Tell a window showing `thread` which Place the host opened for it. It only draws it. */
  opened(route: string, thread: string, place: string, facing?: RouteFacing) {
    for (const listener of this.listeners)
      listener({ type: "route-view-open", route, thread, place, ...(facing ? { facing } : {}) });
  }

  subscribe(listener: (intent: RouteViewOpenIntent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The keys Pea may set on `route`, or why it may set none. */
  settable(route: string): readonly string[] | null {
    const admission = this.admission(route);
    if (!admission) return null;
    return admission.fields
      ? agentFields(admission.fields, "set").map(([key]) => key)
      : admission.builtin
        ? Object.keys(routeAddress(admission.builtin).agent.fields.shape)
        : [];
  }
}
