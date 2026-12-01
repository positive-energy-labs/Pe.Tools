import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  routeAt,
  viewRoute,
  type RouteGraphJson,
  routeAddress,
  type RouteViewMount,
  type RouteViewRoute,
  type ViewCodec,
} from "@pe/agent-contracts";
import { peClient } from "#/host/pe-client";
import { reportFault } from "#/host/diagnostics";
import { followBeat } from "#/host/resource-stream";
import { useRouteCurrent, useRouteSearchSlice } from "@pe/web-kernel/route/activity";

type ReadyViewCodec = ViewCodec & {
  subjectReady?: (patch: Record<string, string>) => Promise<void>;
};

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

export function useRouteViewBridge({
  route,
  thread: explicitThread,
  surface,
  visible,
  page,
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
  /** Identity of what is shown; an ack fails if it moves while a command is pending. */
  context: Record<string, unknown>;
  /** What the shown Page derives; the ack echoes it. */
  facts: Record<string, unknown>;
}) {
  const addressedThread = useRouteSearchSlice((search) => search.thread);
  const thread = explicitThread ?? (surface === "route" ? addressedThread : undefined);
  const routeCurrent = useRouteCurrent();
  const instance = useRef(crypto.randomUUID());
  const publishing = useRef<Promise<void>>(Promise.resolve());
  const lifetime = useRef<{ mountEpoch: string | null } | null>(null);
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
        }
      : null;
  const viewKey = JSON.stringify(raw);
  const view = useMemo(() => JSON.parse(viewKey) as RouteViewMount | null, [viewKey]);
  const current = useRef(view);
  current.current = view;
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
        })
        .catch((cause) => {
          if (cause instanceof Error && "status" in cause && cause.status === 410) {
            owner.mountEpoch = null;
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
  }, [hasView, thread, route, surface]);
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
}
