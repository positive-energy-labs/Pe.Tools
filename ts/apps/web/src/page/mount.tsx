import { browserAddress, historyOf, captureVisit } from "#/route/url";
import {
  documentKeySchema,
  pageAddress,
  pageKeyOf,
  parseContributionKey,
} from "@pe/host-contracts/agent";
import * as podContracts from "@pe/host-contracts/agent/reads/pods";
import { Loading } from "@pe/ui/pane";
import { hasGrid, PodGrid } from "./pod-grid";
import { runtimeFrameUrl } from "@pe/web-kernel/host/runtime";
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { nameOf, subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { useSurfaceHost } from "#/navigation/surface-host";
import { useRead } from "#/work/use-read";
import { PlainRoute } from "#/route/plain-route";
import { usePlace } from "#/frame/navigation";
import { useRouteSubject } from "#/route/route-subject";
import * as contracts from "@pe/host-contracts/agent/reads/page";
import { useShellNavigation } from "#/frame/navigation";
import { reportPageSeen as reportSeen } from "#/host/page-seen";
import { useRouter } from "@tanstack/react-router";

type PageFrameMessage = {
  pe: "page";
  kind: "refusal";
  code: string;
  door: string;
  reason: string;
  remedy?: string;
};
const isFrameMessage = (data: unknown): data is PageFrameMessage =>
  !!data &&
  typeof data === "object" &&
  "pe" in data &&
  data.pe === "page" &&
  "kind" in data &&
  data.kind === "refusal" &&
  "reason" in data &&
  typeof data.reason === "string";

function PageFrame({
  slug,
  target,
  query,
  fragment,
}: {
  slug: string;
  target: string | null;
  query: Readonly<Record<string, string>>;
  fragment: string;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const navigation = useShellNavigation();
  const history = historyOf(useRouter());
  const showPlace = useRef(navigation?.showPlace);
  showPlace.current = navigation?.showPlace;
  const [refusal, setRefusal] = useState<PageFrameMessage | null>(null);
  const { surface, paneSession } = useSurfaceHost();
  const { surface: _surface, session: _session, ...authored } = query;
  const src = runtimeFrameUrl(
    pageAddress(
      slug,
      target,
      {
        ...authored,
        ...(paneSession && { surface, session: paneSession }),
      },
      fragment,
    ),
  );
  const opened = useRef<string | null>(null);
  useEffect(() => {
    setRefusal(null);
    if (opened.current !== src) {
      opened.current = src;
      reportSeen(slug, surface, "opened");
    }
    const viewer = frame.current;
    const source = viewer?.contentWindow;
    const openings = new Set<MessagePort>();
    let active = true;
    const current = () => active && frame.current === viewer && viewer?.contentWindow === source;
    const hear = (event: MessageEvent) => {
      if (
        event.origin !== browserAddress().origin ||
        !viewer ||
        !source ||
        event.source !== source ||
        !current()
      )
        return;
      const { data } = event;
      if (data?.pe === "page" && data.kind === "begin-open") {
        const [port] = event.ports;
        if (!port) return;
        const visit = captureVisit(history);
        openings.add(port);
        port.onmessage = ({ data: reply }) => {
          openings.delete(port);
          port.close();
          if (!current() || !visit.current() || reply?.kind !== "show-place") return;
          if (typeof reply.place === "string") void showPlace.current?.(visit, reply.place);
        };
        port.postMessage("ready");
      }
      if (isFrameMessage(event.data)) {
        setRefusal(event.data);
        reportSeen(slug, surface, "refused", event.data.code);
      }
      if (
        surface === "revit-pane" &&
        document.visibilityState === "visible" &&
        viewer.checkVisibility() &&
        event.data?.kind === "pe.focus-return" &&
        !viewer.closest("[hidden], [inert]")
      ) {
        window.chrome?.webview?.postMessage({ kind: "pe.focus-return" });
      }
    };
    window.addEventListener("message", hear);
    return () => {
      active = false;
      window.removeEventListener("message", hear);
      for (const port of openings) port.close();
    };
  }, [src, surface, slug, history]);
  return (
    <>
      {refusal && (
        <p
          role="alert"
          data-refusal-code={refusal.code}
          data-tone="alarm"
          data-wash=""
          className="px-3 py-2 text-small whitespace-pre-wrap"
        >
          {refusal.reason}
          {refusal.remedy ? ` ${refusal.remedy}` : ""}
        </p>
      )}
      <iframe
        key={src}
        ref={frame}
        className="size-full flex-1 border-0"
        title={`Page ${slug}`}
        src={src}
        onLoad={() => reportSeen(slug, surface, "loaded")}
      />
    </>
  );
}

export function PageRoute(layout: PageLayout) {
  const place = usePlace("page");
  return <PageView key={nameOf(place.page.page)} place={place} layout={layout} />;
}

function PageView({
  place,
  layout,
}: {
  place: ReturnType<typeof usePlace<"page">>;
  layout: PageLayout;
}) {
  const { page, patch: set } = place;
  const slug = nameOf(page.page);
  const search = new URLSearchParams(place.search).toString();
  const reading = useRead(contracts.roster, {}, { target: place.target ?? { kind: "host" } });
  const loading = reading.status === "loading";
  const source = reading.data?.source;
  const error = reading.error ?? (!loading && source?.state === "unknown" ? source.reason : null);
  const fresh =
    reading.status === "ready" && reading.ranOn?.kind === "live" && source?.state === "ready";
  const listed = reading.data?.pages.some((row) => row.slug === slug);
  const pages = fresh || listed ? reading.data?.pages : undefined;
  useRouteSubject("page", search, {
    field: "page",
    noun: "Page",
    options: useMemo(
      () =>
        pages?.map((listed) => ({
          id: subjectCode({ keyKind: "name", key: [listed.slug] }),
          label: listed.title || listed.slug,
        })) ?? null,
      [pages],
    ),
    chosen: page.page.kind === "ids" ? (page.page.ids[0] ?? null) : null,
    choose: (id) => set({ page: { kind: "ids", ids: [id] } }),
  });
  function publishedPage() {
    if (!slug) return <p role="status">Choose a Page.</p>;
    if (listed)
      return (
        <PodPage
          slug={slug}
          target={place.document}
          query={page.query}
          fragment={page.fragment}
          {...layout}
        />
      );
    if (loading) return <p role="status">Loading Pages…</p>;
    if (fresh) return <p role="status">Page {slug} no longer exists.</p>;
    return <p role="alert">The Page list could not be read.</p>;
  }
  return (
    <PlainRoute
      route="page"
      reading={{ value: reading.data, error, loading }}
      panes={{
        main: { busy: loading, node: publishedPage() },
      }}
    />
  );
}

export interface PageLayout {
  readonly beside: (page: ReactNode, grid: ReactNode) => ReactNode;
  readonly pane: ComponentProps<typeof PodGrid>["pane"];
}

function PodPage({ beside, pane, ...props }: ComponentProps<typeof PageFrame> & PageLayout) {
  const target = documentKeySchema.safeParse(props.target).data;
  const pod = parseContributionKey(pageKeyOf(props.slug) ?? "")?.packageId;
  const declared = useRead(
    podContracts.product,
    pod && pod !== "pages" && target ? { pod, document: target } : null,
  );
  if (declared.status === "loading" && declared.data === undefined) return <Loading what="Page" />;
  const page = <PageFrame {...props} />;
  if (!pod || !target || !declared.data || !hasGrid(declared.data)) return page;
  return beside(
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">{page}</div>,
    <PodGrid
      key={`${pod}@${target}`}
      pod={pod}
      target={target}
      declared={declared.data}
      pane={pane}
    />,
  );
}
