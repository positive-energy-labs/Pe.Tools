import { TypedChrome } from "#/frame/chrome";
import { historyOf } from "#/route/address-transport";
import type { RouteFingerprint } from "@pe/agent-contracts";
import { canonicalRouteInput, historyPoseKind } from "@pe/agent-contracts";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import { ownsDocument } from "@pe/web-kernel/route/typed-route";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { useRouter } from "@tanstack/react-router";
import {
  useContext,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouteTarget } from "../route/route-target";
import { hostedRouteAddress, type HostedRouteProps } from "../workbench/hosted-route";
import { AdmissionScope } from "./admission-port";
import { PaneActionSlots } from "./contributions";
import {
  historyRequest,
  isHistoryDisabled,
  publicationPose,
  subscribeHistoryDisabled,
  type HistorySnapshot,
} from "#/work/history";
import { HistoryBoundary, RecordedPoints } from "#/work/history-rail";
import { useRouteAddress } from "./kernel-root";
import { appAtomRegistry } from "./owner";
import { useShellNavigation } from "./places-navigation";
import type { AdmittedAddressPort } from "./typed-address";
import { admittedRouterAddress, type PlaceInput } from "./typed-address";
import { mountTypedRoute, type TypedMount } from "./typed-mount";

const still = () => () => {};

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
  // A retained pane draws one Place: its page reads that Place's row. Pea's dock supplies its own
  // port; a page outside the desk keeps its fields in the address.
  const placeAddress = useShellNavigation()?.address;
  const place = useContext(AdmissionScope)?.place() ?? null;
  const address = useMemo(
    () =>
      supplied ??
      (placeAddress && place ? placeAddress(place) : admittedRouterAddress(historyOf(router))),
    [router, supplied, placeAddress, place],
  );
  const binding = useRouteAddress(module.spec.key, address);
  return (
    <HistoryBoundary address={binding.address}>
      {(snapshot) => (
        <TypedPlace module={module} fingerprint={fingerprint} snapshot={snapshot} {...binding} />
      )}
    </HistoryBoundary>
  );
}

function TypedPlace({
  module,
  address,
  admission,
  visible,
  fingerprint,
  snapshot,
}: ReturnType<typeof useRouteAddress> & {
  snapshot?: HistorySnapshot;
  module: TypedRoute;
  fingerprint: RouteFingerprint;
}) {
  const search = useSyncExternalStore(address.subscribe, () => address.read().toString());
  const fixture = fixtureName(Object.fromEntries(new URLSearchParams(search)));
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
  const documentOwner = ownsDocument(module.spec);
  const pin = documentOwner ? params.get("target") : null;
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
              key: history.point.history.address,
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
    pin,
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
      address,
      fixture,
      target: resolved,
      history,
      readOnly: !!snapshot,
      publicationInstance: instance,
      admission,
      work: { address: null },
      custody: {
        current: () =>
          address.current() &&
          current.current === signature &&
          (!documentOwner || address.read().get("target") === pin),
      },
      recordedPage: history ? pose?.page : undefined,
    }),
    [address, admission, signature],
  );
  const [mounted, setMount] = useState<{ mount: TypedMount; input: PlaceInput } | null>(null);
  const mount = mounted?.input === input ? mounted.mount : null;
  // A retained Place may have received new fields while its address subscription was inactive.
  useLayoutEffect(() => {
    if (visible) mount?.followAddress();
  }, [mount, visible]);
  const [problem, setProblem] = useState<string | null>(null);
  // Saved Work may be available before the inventory establishes the Page's owner.
  const liveDocument = input.target?.kind === "document";
  const held = useRef<typeof mounted>(null);
  useInsertionEffect(
    () => () => {
      const retired = held.current?.mount;
      held.current = null;
      if (retired) setTimeout(() => retired.dispose(), 0);
    },
    [],
  );
  useEffect(() => {
    if ((snapshot && !pose) || (needs !== "browser" && !input.target && !target.documentKey)) {
      held.current?.mount.dispose();
      held.current = null;
      setMount(null);
      setProblem(null);
      return;
    }
    try {
      if (held.current?.input !== input) {
        held.current?.mount.dispose();
        held.current = { input, mount: mountTypedRoute(module, input, fingerprint) };
      }
      const state = held.current;
      setMount(state);
      setProblem(null);
      return () => state.mount.release();
    } catch (error) {
      held.current = null;
      setMount(null);
      setProblem(String(error));
    }
  }, [module, input, visible]);
  const historyDisabled = useSyncExternalStore(
    subscribeHistoryDisabled,
    isHistoryDisabled,
    () => false,
  );
  const lastPose = useRef("");
  useEffect(() => {
    if (!mount) return;
    const remember = () => {
      const page = mount.page.read();
      if (
        isHistoryDisabled() ||
        snapshot ||
        !target.documentKey ||
        fixture !== null ||
        !mount.urlCurrent()
      )
        return;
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
      void historyRequest("", { kind: historyPoseKind, document: target.documentKey, pose })
        .then(() => window.dispatchEvent(new Event("pe:history-change")))
        .catch(() => {});
    };
    remember();
    return mount.subscribe(remember);
  }, [mount, snapshot, target.documentKey, instance, fixture, module]);
  // Slice 6.1: a script awaits `[data-url-settled]` before it reads or reloads the URL. A Place
  // whose `?target` does not parse never claims it, so a re-encoded target shows here first.
  const addressStatus = useSyncExternalStore(mount?.subscribe ?? still, () => {
    if (!mount || !visible) return null;
    // A document roster can still be loading after every drawn pane and docked Pea have settled.
    if (liveDocument && mount.targetFieldsPending()) return "validating";
    return mount.urlCurrent() ? "settled" : null;
  });
  if (snapshot && !pose)
    return (
      <p role="status">This route was never published at this point, or its Page is ambiguous</p>
    );
  const timelineDocument = snapshot?.point.document ?? target.documentKey;
  const recorded = historyDisabled ? null : (
    <RecordedPoints
      document={timelineDocument}
      route={module.spec.key}
      address={address}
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
          <p role="alert">{problem}</p>
        </>
      ) : mount ? (
        <TypedChrome
          mount={mount}
          recorded={recorded}
          timelineScope={{ document: timelineDocument }}
          thread={params.get("thread") ?? undefined}
          place={admission?.place() ?? undefined}
        />
      ) : (
        <>
          {binding ? (
            <OutcomeLine kind="busy" label="Document" says="Finding the open document" />
          ) : (
            <p role="status">
              {target.resolution.kind === "failed"
                ? target.resolution.message
                : (target.bindingLost?.sentence ??
                  (target.several
                    ? "Several documents are open; choose one."
                    : target.resolution.kind === "choose" && target.resolution.reason === "missing"
                      ? "Choose an open document."
                      : "Document unavailable; choose an exact document again."))}
            </p>
          )}
        </>
      )}
    </section>
  );
}
export function TypedShell(props: Parameters<typeof TypedRouteView>[0]) {
  return (
    <PaneActionSlots route={props.module.spec.key}>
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
