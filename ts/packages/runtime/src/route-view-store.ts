import {
  agentFields,
  builtinViewRoute,
  routeAddress,
  viewOpenLink,
  viewRoute,
  type AdmittedView,
  type RouteView,
  type RouteViewAck,
  type RouteViewOpen,
  type RouteViewOpenIntent,
} from "@pe/agent-contracts";

type Lease = { view: RouteView; revision: number; seen: number };
type Intent = {
  type: "route-view-intent";
  route: string;
  thread: string;
  instance: string;
  commandId: string;
  revision: number;
  patch: Record<string, string>;
};
const MAX_AGE_MS = 15_000;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Mounted Page state of every route that leases a view (`viewRoute`), never Work. A command succeeds
 * only after the view acknowledges its render.
 */
export class RouteViewStore {
  /** Admitted routes fence keys by agent policy; the browser's Page owner holds their codecs and decodes. */
  constructor(private readonly registered: () => readonly AdmittedView[] = () => []) {}
  /** Read live at every call, so a withdrawn registration refuses at once. */
  private admitted(route: string) {
    return this.registered().find((each) => each.key === route) ?? null;
  }
  private leases = new Map<string, Lease>();
  /** The host's one membership check: builtin `agent` address, or registered opt-in admission. */
  leasesView(route: string) {
    return viewRoute(route, this.admitted(route)) !== null;
  }
  private listeners = new Set<(intent: Intent | RouteViewOpenIntent) => void>();
  private pending = new Map<
    string,
    {
      lease: Lease;
      patch: Record<string, string>;
      resolve: (value: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  publish(view: RouteView) {
    this.prune();
    const prior = this.leases.get(view.instance);
    const revision = prior && same(prior.view, view) ? prior.revision : (prior?.revision ?? 0) + 1;
    const lease = { view, revision, seen: Date.now() };
    this.leases.set(view.instance, lease);
    return { ...view, revision };
  }

  remove(instance: string) {
    this.leases.delete(instance);
    for (const [id, pending] of this.pending) {
      if (pending.lease.view.instance === instance)
        this.finish(id, { ok: false, error: "view lease was released" });
    }
  }

  select(thread: string, route: string, instance?: string) {
    this.prune();
    const views = [...this.leases.values()]
      .filter(
        (lease) =>
          lease.view.thread === thread &&
          lease.view.route === route &&
          Date.now() - lease.seen < MAX_AGE_MS,
      )
      .map((lease) => ({ ...lease.view, revision: lease.revision }));
    if (instance) return views.find((view) => view.instance === instance) ?? null;
    return views.length === 1
      ? views[0]
      : {
          ok: false,
          error: views.length
            ? `ambiguous mounted ${route} views`
            : `no mounted ${route} view; route:${route}.set-view asks the browser showing this conversation to open it`,
          instances: views.map((view) => view.instance),
        };
  }

  /** Commands are live delivery only. A later subscriber cannot open an old tool accidentally. */
  open(route: RouteView["route"], input: RouteViewOpen) {
    const view = viewRoute(route, this.admitted(route));
    if (!view) return { ok: false as const, error: `${route} is not a registered view` };
    const link = viewOpenLink(view, input.target);
    const commandId = crypto.randomUUID();
    for (const listener of this.listeners)
      listener({
        type: "route-view-open",
        route,
        thread: input.thread,
        link,
        commandId,
      });
    return { ok: true as const, commandId };
  }

  subscribe(listener: (intent: Intent | RouteViewOpenIntent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async set(
    thread: string,
    route: string,
    instance: string,
    revision: number,
    patch: Record<string, string>,
  ) {
    const selected = this.select(thread, route, instance);
    if (!selected || "ok" in selected) return { ok: false, error: "view unavailable" };
    const lease = this.leases.get(instance)!;
    const fields = this.admitted(lease.view.route)?.fields ?? null;
    const settable = fields && new Set(agentFields(fields, "set").map(([key]) => key));
    // A Pod has no builtin address: only the builtin branch reads one.
    const builtin = builtinViewRoute(lease.view.route);
    const agent = settable || !builtin ? null : routeAddress(builtin).agent;
    if (!settable && !agent) return { ok: false, error: "view unavailable" };
    if (
      !Object.keys(patch).length ||
      (settable
        ? Object.entries(patch).some(
            ([key, text]) => !settable.has(key) || typeof text !== "string",
          )
        : !agent!.patch.safeParse(patch).success) ||
      Object.keys(patch).some((key) => !(key in lease.view.page))
    )
      return { ok: false, error: `patch names keys Pea may not set on ${route}` };
    if (selected.revision !== revision)
      return { ok: false, error: "view changed; read it again", view: selected };
    if ([...this.pending.values()].some((entry) => entry.lease.view.instance === instance))
      return { ok: false, error: "view command already pending" };
    // An admitted route's owner settles the move itself (pea-origin acceptPage); the host never decodes.
    const settled = settable ? { ok: true as const, patch } : agent!.settle(lease.view.page, patch);
    if (!settled.ok) return settled;
    if (Object.keys(settled.patch).some((key) => !(key in lease.view.page)))
      return { ok: false, error: `patch names keys Pea may not set on ${route}` };
    patch = settled.patch;
    const commandId = crypto.randomUUID();
    const result = new Promise<unknown>((resolve) => {
      const timer = setTimeout(
        () =>
          this.finish(commandId, {
            ok: false,
            outcome: "unacknowledged",
            error: "view did not acknowledge the patch",
          }),
        8_000,
      );
      this.pending.set(commandId, { lease, patch, resolve, timer });
    });
    for (const listener of this.listeners)
      listener({ type: "route-view-intent", route, thread, instance, commandId, revision, patch });
    return result;
  }

  /**
   * The browser's answer to one pending command. A stale or foreign answer (no pending command, or
   * another instance or revision) settles nothing. A refusal settles only when the page it reports
   * is the page Pea leased and still the current lease page, on the same thread and context: the
   * patch was refused whole. A correlated answer whose view no longer matches ends `stale`.
   */
  ack(input: RouteViewAck) {
    const pending = this.pending.get(input.commandId);
    if (
      !pending ||
      pending.lease.view.instance !== input.instance ||
      pending.lease.revision !== input.revision
    )
      return { ok: false, error: "stale view command" };
    const current = this.leases.get(input.instance)?.view;
    const sameView =
      !!current &&
      current.thread === pending.lease.view.thread &&
      same(current.context, pending.lease.view.context);
    if (input.outcome === "refused") {
      if (
        !sameView ||
        !same(input.page, pending.lease.view.page) ||
        !same(input.page, current.page)
      ) {
        this.finish(input.commandId, {
          ok: false,
          outcome: "stale",
          error: "view changed while the patch was refused; read it again",
          ...(current ? { view: current } : {}),
        });
        return { ok: false, error: "view changed before the refusal was reported" };
      }
      this.finish(input.commandId, {
        ok: false,
        outcome: "refused",
        refusal: input.refusal,
        instance: input.instance,
        revision: input.revision,
        page: input.page,
      });
      return { ok: true };
    }
    if (
      !sameView ||
      !same(current.page, input.page) ||
      !same(current.facts, input.facts) ||
      // Admitted owners decode names into identities; only legacy codecs promise wire equality.
      (!this.admitted(current.route) &&
        Object.entries(pending.patch).some(([key, value]) => input.page[key] !== value))
    ) {
      this.finish(input.commandId, {
        ok: false,
        outcome: "stale",
        error: "view changed before the patch was acknowledged; read it again",
        ...(current ? { view: current } : {}),
      });
      return { ok: false, error: "view context changed before acknowledgement" };
    }
    this.finish(input.commandId, {
      ok: true,
      outcome: "rendered",
      page: input.page,
      facts: input.facts,
      instance: input.instance,
    });
    return { ok: true };
  }

  private finish(id: string, result: unknown) {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    pending.resolve(result);
  }

  private prune() {
    for (const [instance, lease] of this.leases) {
      if (Date.now() - lease.seen >= MAX_AGE_MS) this.remove(instance);
    }
  }
}
