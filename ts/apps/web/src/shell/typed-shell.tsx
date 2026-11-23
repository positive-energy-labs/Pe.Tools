import {
  useContext,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter } from "@tanstack/react-router";
import { canonicalRouteInput } from "@pe/agent-contracts";
import { useRouteTarget } from "../route/route-target";
import { appAtomRegistry } from "./owner";
import { admittedRouterAddress, type PlaceInput } from "./typed-address";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { HistoryBoundary, RecordedPoints } from "./history-rail";
import { historyRequest, publicationPose, type HistorySnapshot } from "./history";
import { DocumentPicker } from "./document-picker";
import { ownsDocument } from "@pe/web-kernel/route/typed-route";
import { PaneActionSlots } from "./contributions";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { useRouteAddress } from "./kernel-root";
import { mountTypedRoute, type TypedMount } from "./typed-mount";
import type { TypedRoute } from "@pe/web-kernel/route/typed-route";
import type { RouteFingerprint } from "@pe/agent-contracts";
import type { AdmittedAddressPort } from "./typed-address";
import { hostedRouteAddress, type HostedRouteProps } from "../workbench/hosted-route";
import { TypedChrome } from "#/frame/chrome";
import { FrameDocument } from "#/frame/measure";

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
  const address = useMemo(
    () => supplied ?? admittedRouterAddress(router.history),
    [router, supplied],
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
  const frameDocument = useContext(FrameDocument) === "frame";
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
  const rawPin = documentOwner ? params.get("target") : null;
  const pin = admission?.projectPin(address.historyEntry(), rawPin) ?? rawPin;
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
      address,
      fixture,
      target: resolved,
      history,
      readOnly: !!snapshot,
      publicationInstance: instance,
      admission,
      work: { address: null, open: null },
      custody: {
        current: () =>
          address.current() &&
          current.current === signature &&
          (!documentOwner || address.read().get("target") === rawPin),
      },
      recordedPage: history ? pose?.page : undefined,
    }),
    [address, admission, signature],
  );
  const [mounted, setMount] = useState<{ mount: TypedMount; input: PlaceInput } | null>(null);
  const mount = mounted?.input === input ? mounted.mount : null;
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
  const lastPose = useRef("");
  useEffect(() => {
    if (!mount) return;
    const remember = () => {
      const page = mount.page.read();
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
  }, [mount, snapshot, target.documentKey, instance, fixture, module]);
  // Slice 6.1: a script awaits `[data-url-settled]` before it reads or reloads the URL. A Place
  // whose `?target` does not parse never claims it, so a re-encoded target shows here first.
  const addressStatus = useSyncExternalStore(mount?.subscribe ?? still, () => {
    if (!mount || !visible) return null;
    // A document roster can still be loading after every drawn pane and docked Pea have settled.
    if (liveDocument && mount.targetFieldsPending()) return "validating";
    return mount.urlCurrent() ? "settled" : null;
  });
  const document = frameDocument ? null : (
    <DocumentPicker
      place={{ address }}
      target={resolved}
      needs={module.spec.optionalTarget ?? needs}
      enabled={fixture === null && !snapshot && documentOwner}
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
          {document}
          <p role="alert">{problem}</p>
        </>
      ) : mount ? (
        <TypedChrome
          mount={mount}
          document={document}
          recorded={recorded}
          thread={params.get("thread") ?? undefined}
          place={admission?.place() ?? undefined}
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
