import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import {
  routeAt,
  viewRoute,
  type RouteGraphJson,
  routeAddress,
  type RouteViewMount,
  type RouteViewSet,
  type RouteViewRoute,
  type ViewCodec,
} from "@pe/agent-contracts";
import { peClient } from "#/host/pe-client";
import { reportFault } from "#/host/diagnostics";
import { followBeat, useHostEvents } from "#/host/resource-stream";
import { causeRefusal, refuse, type Refusal } from "./refusal";
import { useRouteCurrent, useRouteSearchSlice } from "@pe/web-kernel/route/activity";

type ReadyViewCodec = ViewCodec & {
  subjectReady?: (patch: Record<string, string>) => Promise<void>;
};
type PageIntent =
  | { ok: true; moved: boolean; receipt: { current(): boolean; rendered(page: object): boolean } }
  | { ok: false; refusal: Refusal };

/**
 * Whether the host leases this typed route's view (`ViewDeliveryBroker.leasesView`), decided the host's
 * way: a route at a builtin's path is that builtin and leases only if its address declares `agent`
 * (the Pea workbench, key "chat" at /pea, declares none); any other route leases by its agent
 * fields. A route outside the channel never publishes, so it never PUTs to a door the host refuses.
 */
export const leasesView = (data: Pick<RouteGraphJson, "key" | "address" | "name" | "fields">) =>
  viewRoute(routeAt(data.address) ?? data.key, {
    key: data.key,
    title: data.name,
    address: data.address,
    fields: data.fields,
  }) !== null;

type Intent = RouteViewSet & {
  type: "route-view-intent";
  route: string;
  commandId: string;
};

export function useRouteViewBridge({
  route,
  thread: explicitThread,
  surface,
  visible,
  page,
  apply,
  context,
  facts,
  codec,
}: (
  | { route: RouteViewRoute; codec?: ReadyViewCodec }
  /** A registered route leases with its owner codec; the host checks it is registered and opted in. */
  | { route: string; codec: ReadyViewCodec }
) & {
  thread?: string;
  surface: "chat" | "route";
  /** False while the route shows nothing Pea could address (no thread, hidden, or a stage with no view). */
  visible: boolean;
  /** The route's Page; the lease carries its agent keys, as their codecs write them (`agent.write`). */
  page: object;
  /** Applies Pea's patch, typed (`agent.read`), through the route's Page as one pushed move. */
  apply: (patch: object) => PageIntent;
  /** Identity of what is shown; an ack fails if it moves while a command is pending. */
  context: Record<string, unknown>;
  /** What the shown Page derives; the ack echoes it. */
  facts: Record<string, unknown>;
}) {
  const addressedThread = useRouteSearchSlice((search) => search.thread);
  const thread = explicitThread ?? (surface === "route" ? addressedThread : undefined);
  const routeCurrent = useRouteCurrent();
  const instance = useRef(crypto.randomUUID());
  const revision = useRef<number | null>(null);
  const published = useRef<RouteViewMount | null>(null);
  const publishing = useRef<Promise<void>>(Promise.resolve());
  const lifetime = useRef<{ mountEpoch: string | null } | null>(null);
  const [intent, setIntent] = useState<{
    event: Intent;
    patch: object;
    receipt: Extract<PageIntent, { ok: true }>["receipt"];
    context: string;
  } | null>(null);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  useEffect(() => {
    const changed = () => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", changed);
    changed();
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  // No codec means the builtin branch: only a `RouteViewRoute` may omit one.
  const lease: ReadyViewCodec = codec ?? routeAddress(route as RouteViewRoute).agent;
  // The explicit Pea open this rendered Place answers (page-local history, set by the Places'
  // route-view-open listener). MCP waits for this command's ID.
  // Read at render: the navigation that sets it re-renders this route; a chat pane has no router.
  const openCommandId = (
    useRouter({ warn: false })?.state.location.state as
      | { __peViewOpenCommandId?: string }
      | undefined
  )?.__peViewOpenCommandId;
  const mountedCommand = surface === "route" ? openCommandId : undefined;
  const addressed = lease.write(page);
  const raw: RouteViewMount | null =
    thread && visible && pageVisible && routeCurrent()
      ? {
          route,
          thread,
          instance: instance.current,
          surface,
          page: addressed,
          context,
          facts,
          ...(mountedCommand ? { openCommandId: mountedCommand } : {}),
        }
      : null;
  const viewKey = JSON.stringify(raw);
  const view = useMemo(() => JSON.parse(viewKey) as RouteViewMount | null, [viewKey]);
  const current = useRef(view);
  const currentPage = useRef(page);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  current.current = view;
  currentPage.current = page;
  const publish = useCallback(
    (value: RouteViewMount) => {
      const owner = lifetime.current;
      if (!owner) return Promise.resolve();
      const next = publishing.current
        .catch((error) => {
          console.error("view-bridge: asynchronous operation failed", error);
        })
        .then(async () => {
          if (lifetime.current !== owner || !routeCurrent() || current.current !== value) return;
          const mountEpoch = owner.mountEpoch;
          const params = { route: value.route };
          const receipt = mountEpoch
            ? await peClient.call("view.publish", { params, body: { ...value, mountEpoch } })
            : await peClient.call("view.mount", { params, body: value });
          owner.mountEpoch = receipt.mountEpoch;
          if (lifetime.current === owner && routeCurrent() && current.current === value) {
            revision.current = receipt.revision;
            published.current = value;
          }
        })
        .catch((cause) => {
          if (cause instanceof Error && "status" in cause && cause.status === 410) {
            owner.mountEpoch = null;
            if (lifetime.current === owner) revision.current = null;
            return;
          }
          reportFault({ code: "host.failed", routeCode: route, streamKind: "view.publish" }, cause);
          throw cause;
        });
      publishing.current = next;
      return next;
    },
    [routeCurrent, route],
  );
  const hasView = Boolean(view);
  // Establish the live setup before publication. StrictMode and Activity can replace it
  // without replacing the component: queued work from the retired setup owns no live lease.
  useEffect(() => {
    if (!hasView) return;
    const owner: { mountEpoch: string | null } = { mountEpoch: null };
    lifetime.current = owner;
    return () => {
      if (lifetime.current !== owner) return;
      lifetime.current = null;
      revision.current = null;
      published.current = null;
      // Release only a lease the host really took; a view that never published has nothing to remove.
      publishing.current = publishing.current
        .catch((error) => {
          console.error("view-bridge: asynchronous operation failed", error);
        })
        .then(async () => {
          if (!owner.mountEpoch) return;
          await peClient.call(
            "view.remove",
            {
              params: { route, instance: instance.current },
              query: { mountEpoch: owner.mountEpoch },
            },
            { keepalive: true },
          );
        })
        .catch((cause) =>
          reportFault({ code: "host.failed", routeCode: route, streamKind: "view.remove" }, cause),
        );
    };
  }, [hasView, thread, route, surface, mountedCommand]);
  useEffect(() => {
    if (!view) return;
    // The lease renews every 5 s, and backs off while the host does not answer (`followBeat`).
    return followBeat(
      () =>
        (current.current ? publish(current.current) : Promise.resolve()).catch((error) => {
          console.error("view-bridge: asynchronous operation failed", error);
          throw error;
        }),
      5_000,
    );
  }, [view, publish]);
  const applyIntent = useCallback(
    async (event: Intent) => {
      const value = current.current;
      const visible = () => document.visibilityState !== "hidden";
      if (
        event.type !== "route-view-intent" ||
        !value ||
        !routeCurrent() ||
        event.route !== value.route ||
        !visible() ||
        event.thread !== value.thread ||
        event.instance !== value.instance ||
        event.mountEpoch !== lifetime.current?.mountEpoch ||
        event.revision !== revision.current ||
        JSON.stringify(published.current) !== JSON.stringify(value)
      )
        return;
      // A refusal is answered at once, against the page Pea leased: the owner refused the patch whole,
      // so that page still stands; the store settles it only if it is still the current lease page.
      const refused = (refusal: Refusal) =>
        void peClient
          .call("view.ack", {
            params: { route: value.route },
            body: {
              outcome: "refused",
              instance: value.instance,
              commandId: event.commandId,
              mountEpoch: event.mountEpoch,
              revision: event.revision,
              page: value.page,
              refusal: {
                code: refusal.code,
                message: (refusal.message || "The Page refused the patch").slice(0, 2000),
                ...(refusal.detail ? { detail: refusal.detail.slice(0, 4000) } : {}),
              },
            },
          })
          .catch((cause) =>
            reportFault({ code: "host.failed", routeCode: route, streamKind: "view.ack" }, cause),
          );
      let patch: object;
      try {
        const owner = lifetime.current;
        await lease.subjectReady?.(event.patch);
        if (
          lifetime.current !== owner ||
          event.mountEpoch !== owner?.mountEpoch ||
          event.revision !== revision.current ||
          !routeCurrent() ||
          !visible() ||
          JSON.stringify(current.current?.page) !== JSON.stringify(value.page) ||
          JSON.stringify(current.current?.context) !== JSON.stringify(value.context)
        )
          return refused(refuse("conflict", "The Page changed while reading the subject roster"));
        // `value` is the view this hook published, so its codec is this lease's.
        patch = lease.read(event.patch);
      } catch (cause) {
        return refused(refuse("failed", causeRefusal(cause).message));
      }
      const result = applyRef.current(patch);
      if (!result.ok) return refused(result.refusal);
      // No move: only a page that already holds the patch may acknowledge it (against the unchanged
      // snapshot); otherwise the Page did nothing Pea asked for, and says so.
      const wanted = lease.write(patch);
      if (!result.moved && Object.keys(event.patch).some((key) => value.page[key] !== wanted[key]))
        return refused(refuse("conflict", "The Page made no move for this patch"));
      setIntent({ event, patch, receipt: result.receipt, context: JSON.stringify(value.context) });
    },
    [routeCurrent, lease],
  );
  const onEvent = useCallback(
    (event: Intent) => {
      if (event.type !== "route-view-intent") return;
      // The host can deliver an intent before the publication's HTTP response reaches this
      // browser. Join that receipt first, then apply the unchanged instance/revision/context fences.
      void publishing.current
        .catch((error) => {
          console.error("view-bridge: asynchronous operation failed", error);
        })
        .then(() => applyIntent(event));
    },
    [applyIntent],
  );
  useHostEvents(Boolean(view), onEvent);
  useEffect(() => {
    if (!intent || !view) return;
    const { event, receipt } = intent;
    const eligible = () =>
      routeCurrent() &&
      document.visibilityState !== "hidden" &&
      receipt.current() &&
      receipt.rendered(currentPage.current) &&
      current.current === view &&
      event.thread === view.thread &&
      event.instance === view.instance &&
      event.mountEpoch === lifetime.current?.mountEpoch &&
      JSON.stringify(view.context) === intent.context;
    if (!eligible()) return;
    // The rendered page holds the patch once each key writes back as its codec writes the decoded value.
    const wanted = lease.write(intent.patch);
    if (Object.keys(event.patch).some((key) => view.page[key] !== wanted[key])) return;
    let canceled = false;
    void publish(view)
      .then(async () => {
        if (canceled || !eligible()) return;
        await peClient
          .call("view.ack", {
            params: { route },
            body: {
              outcome: "rendered",
              instance: instance.current,
              commandId: event.commandId,
              mountEpoch: event.mountEpoch,
              revision: event.revision,
              page: view.page,
              facts: view.facts,
            },
          })
          .catch((cause) => {
            reportFault({ code: "host.failed", routeCode: route, streamKind: "view.ack" }, cause);
            throw cause;
          });
        if (!canceled) setIntent(null);
      })
      .catch((error) => {
        console.error("view-bridge: asynchronous operation failed", error);
      });
    return () => {
      canceled = true;
    };
  }, [intent, view, page, publish, route, lease, routeCurrent]);
}
