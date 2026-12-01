import {
  agentFields,
  routeAddress,
  viewOpenLink,
  viewRoute,
  type AdmittedView,
  type RouteView,
  type RouteViewAck,
  type RouteViewMount,
  type RouteViewOpen,
  type RouteViewOpenIntent,
  type RouteViewSet,
} from "@pe/agent-contracts";
import { settleOnce } from "./obligation.ts";

type Snapshot = Readonly<RouteView & { revision: number }>;
type Mount = { snapshot: Snapshot; seen: number };
type Intent = RouteViewSet & { type: "route-view-intent"; route: string; commandId: string };
type Outcome = { ok: boolean; [key: string]: unknown };
type Pending = { basis: Snapshot; commandId: string; complete: (result: Outcome) => void };
const MAX_AGE_MS = 15_000;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

class MountIndex {
  constructor(private readonly records: ReadonlyMap<string, Mount>) {}

  get(instance: string) {
    const mount = this.records.get(instance);
    return mount && Date.now() - mount.seen < MAX_AGE_MS ? mount.snapshot : null;
  }

  opened(thread: string, route: string, commandId: string) {
    return [...this.records.keys()]
      .map((key) => this.get(key))
      .find(
        (view) =>
          view?.thread === thread && view.route === route && view.openCommandId === commandId,
      );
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
            : `no mounted ${route} view; use route:${route}.open in this conversation`,
          instances: views.map((view) => view.instance),
        };
  }
}

export class ViewDeliveryBroker {
  private readonly records = new Map<string, Mount>();
  readonly mounts = new MountIndex(this.records);
  private readonly listeners = new Set<(intent: Intent | RouteViewOpenIntent) => void>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly registered: () => readonly AdmittedView[] = () => []) {}

  private admission(route: string) {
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
      previous.surface !== view.surface ||
      previous.openCommandId !== view.openCommandId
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
    const pending = this.pending.get(instance);
    this.pending.delete(instance);
    pending?.complete({ ok: false, outcome: "stale", error: "view mount was released" });
  }

  open(route: string, input: RouteViewOpen) {
    const view = this.admission(route);
    if (!view) return { ok: false as const, error: `${route} is not a registered view` };
    const opened = viewOpenLink(view, input.target, input.subject);
    if (!opened.ok) return opened;
    const { link } = opened;
    const commandId = crypto.randomUUID();
    this.broadcastOpen({
      type: "route-view-open",
      route,
      thread: input.thread,
      link,
      commandId,
      ...(input.subject !== undefined ? { subject: true } : {}),
      ...(input.facing ? { facing: input.facing } : {}),
    });
    return { ok: true as const, commandId };
  }

  broadcastOpen(intent: RouteViewOpenIntent) {
    for (const listener of this.listeners) listener(intent);
  }

  subscribe(listener: (intent: Intent | RouteViewOpenIntent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async set(route: string, input: RouteViewSet): Promise<Outcome> {
    const { instance, mountEpoch, thread, revision, patch } = input;
    const admission = this.admission(route);
    const basis = this.mounts.get(instance);
    if (
      !admission ||
      basis?.route !== route ||
      basis.thread !== thread ||
      basis.mountEpoch !== mountEpoch
    )
      return { ok: false, error: "view unavailable" };
    if (basis.revision !== revision)
      return { ok: false, error: "view changed; read it again", view: basis };
    const allowed = admission.fields
      ? agentFields(admission.fields, "set").map(([key]) => key)
      : admission.builtin
        ? Object.keys(routeAddress(admission.builtin).agent.fields.shape)
        : [];
    const keys = Object.keys(patch);
    if (
      !keys.length ||
      keys.some((key) => !allowed.includes(key) || !Object.hasOwn(basis.page, key))
    )
      return { ok: false, error: `patch names keys Pea may not set on ${route}` };
    if (this.pending.has(instance)) return { ok: false, error: "view command already pending" };

    const commandId = crypto.randomUUID();
    const reply = new Promise<Outcome>((complete) => {
      this.pending.set(instance, { basis, commandId, complete });
    });
    const obligation = settleOnce(() => {
      if (this.pending.get(instance)?.commandId === commandId) {
        for (const listener of this.listeners)
          listener({ ...input, type: "route-view-intent", route, commandId });
      }
      return reply;
    }, 8_000);
    const terminal = await obligation.result;
    if (this.pending.get(instance)?.commandId === commandId) this.pending.delete(instance);
    return terminal.kind === "resolve"
      ? terminal.value
      : { ok: false, outcome: "unacknowledged", error: "view did not acknowledge the patch" };
  }

  ack(route: string, input: RouteViewAck) {
    const pending = this.pending.get(input.instance);
    const current = this.mounts.get(input.instance);
    if (
      !pending ||
      pending.basis.route !== route ||
      current?.mountEpoch !== input.mountEpoch ||
      pending.basis.mountEpoch !== input.mountEpoch ||
      pending.commandId !== input.commandId ||
      pending.basis.revision !== input.revision
    )
      return { ok: false, error: "stale view command" };
    this.pending.delete(input.instance);
    // Correlate the browser's answer with the published snapshot. Page acceptance happens in the browser.
    if (
      !same(current.context, pending.basis.context) ||
      !same(current.page, input.page) ||
      (input.outcome === "rendered"
        ? !same(current.facts, input.facts)
        : !same(pending.basis.page, input.page))
    ) {
      const error = "view changed before acknowledgement; read it again";
      pending.complete({ ok: false, outcome: "stale", error, view: current });
      return { ok: false, error };
    }
    const { commandId: _commandId, ...receipt } = input;
    pending.complete({
      ...receipt,
      ok: receipt.outcome === "rendered",
      revision: current.revision,
    });
    return { ok: true };
  }
}
