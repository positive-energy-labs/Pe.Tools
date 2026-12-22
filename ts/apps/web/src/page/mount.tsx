import { browserAddress, historyOf, captureVisit } from "#/route/url";
import { pageAddress } from "@pe/host-contracts/agent";
import { runtimeFrameUrl } from "@pe/web-kernel/host/runtime";
import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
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

/**
 * What a framed Page posts to the app (ADR 0062, the Page frame contract). A closed union: a later
 * kind (a size, for a Page drawn in a reply) is a new member, never a new channel.
 */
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

/**
 * A Page on its document: an iframe of its address, keyed by the Page and the target, so a new
 * target reloads the Page rather than changing its document under it while it runs.
 */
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
  // One report per address this frame opens: an effect that runs again (development's double run,
  // a hidden pane shown again) is not another open.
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
        // `load` says the frame's document arrived, not that the Page drew what it meant to.
        onLoad={() => reportSeen(slug, surface, "loaded")}
      />
    </>
  );
}

/**
 * /page as a plain file route (ADR 0067, Contract 3): the Page is the subject (`?page=`), its
 * document the address's `target`, and the roster one host reading.
 */
export function PageRoute() {
  const place = usePlace("page");
  const { page, patch: set } = place;
  // The Place's own link text: the scope its subject is stated under (`useRouteSubject`).
  const search = new URLSearchParams(place.search).toString();
  const reading = useRead(contracts.roster, {}, { target: place.target ?? { kind: "host" } });
  const pages = reading.data?.pages;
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
  return (
    <PlainRoute
      route="page"
      reading={{ value: reading.data, error: reading.error, loading: reading.status === "loading" }}
      panes={{
        main: {
          busy: reading.status === "loading",
          node: pages ? (
            <PublishedPage
              slug={nameOf(page.page)}
              target={place.document}
              query={page.query}
              fragment={page.fragment}
              pages={pages}
            />
          ) : null,
        },
      }}
    />
  );
}

function PublishedPage({
  slug,
  target,
  query,
  fragment,
  pages,
}: {
  slug: string;
  target: ComponentProps<typeof PageFrame>["target"];
  query: ComponentProps<typeof PageFrame>["query"];
  fragment: string;
  pages: readonly { slug: string }[];
}) {
  if (!slug) return <p role="status">Choose a Page.</p>;
  // A Page whose folder is gone (a chat card keeps its publication's record) says so here, rather
  // than framing the host's 404.
  if (!pages.some((listed) => listed.slug === slug))
    return <p role="status">Page {slug} no longer exists.</p>;
  return <PageFrame slug={slug} target={target} query={query} fragment={fragment} />;
}
