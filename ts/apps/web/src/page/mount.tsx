import { historyOf, captureVisit } from "#/route/url";
import { pageAddress, shellBasisSchema } from "@pe/host-contracts/agent";
import { paneIntentSchema, panePresentationSchema } from "@pe/host-contracts/agent/browser";
import { runtimeFrameUrl } from "@pe/web-kernel/host/runtime";
import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { nameOf, subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { useSurfaceHost } from "#/navigation/surface-host";
import { useRead } from "#/work/use-read";
import { PlainRoute } from "#/route/plain-route";
import { useRouteFields } from "#/route/route-fields";
import { useRouteSubject } from "#/route/route-subject";
import * as contracts from "./contract";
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
  const { surface } = useSurfaceHost();
  const src = runtimeFrameUrl(pageAddress(slug, target, query, fragment));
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
    const native = surface === "revit-pane" ? window.chrome?.webview : undefined;
    const visible = () =>
      current() &&
      !viewer?.closest("[hidden], [inert]") &&
      !!viewer?.getClientRects().length &&
      viewer.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
    let load: string | undefined;
    const probe = () => {
      if (visible()) source?.postMessage({ kind: "pe.pane-probe" }, "*");
    };
    const receive = ({ data }: { data: unknown }) => {
      if (
        !visible() ||
        typeof data !== "object" ||
        !data ||
        !("kind" in data) ||
        data.kind !== "pe.pane-press" ||
        !("intent" in data)
      )
        return;
      const intent = paneIntentSchema.safeParse(data.intent).data;
      if (intent && intent.load === load)
        source?.postMessage({ kind: "pe.pane-press", intent }, "*");
    };
    const pulse = native && setInterval(probe, 1000);
    native?.addEventListener("message", receive);
    // Only this frame's own window speaks for this Page; the sandboxed Page has an opaque origin.
    const hear = (event: MessageEvent) => {
      if (!viewer || !source || event.source !== source || !current()) return;
      const { data } = event;
      if (native && visible() && event.origin === "null" && data?.kind === "pe.pane-presented") {
        const presentation = panePresentationSchema.safeParse(data.presentation).data;
        if (presentation && presentation.document === target) {
          load = presentation.load;
          native.postMessage({ kind: "pe.pane-presented", presentation });
        }
      }
      if (data?.pe === "page" && data.kind === "begin-open") {
        const [port] = event.ports;
        if (!port) return;
        const visit = captureVisit(history);
        openings.add(port);
        port.onmessage = ({ data: reply }) => {
          openings.delete(port);
          port.close();
          if (!current() || !visit.current() || reply?.kind !== "show-place") return;
          const revision = shellBasisSchema.safeParse(reply.revision);
          if (revision.success && typeof reply.place === "string")
            void showPlace.current?.(visit, reply.place, revision.data, current);
        };
        port.postMessage("ready");
      }
      if (isFrameMessage(event.data)) {
        setRefusal(event.data);
        reportSeen(slug, surface, "refused", event.data.code);
      }
      if (
        surface === "revit-pane" &&
        event.origin === "null" &&
        event.data?.kind === "pe.focus-return" &&
        !viewer.closest("[hidden], [inert]")
      ) {
        const native = window.chrome?.webview;
        native?.postMessage({ kind: "pe.focus-return" });
      }
    };
    window.addEventListener("message", hear);
    if (native) probe();
    return () => {
      active = false;
      window.removeEventListener("message", hear);
      if (pulse !== undefined) clearInterval(pulse);
      native?.removeEventListener("message", receive);
      for (const port of openings) port.close();
    };
  }, [src, surface, slug, target, history]);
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
        // The host serves the Page sandboxed; the frame keeps it so across the Page's own
        // navigations (ADR 0062). No allow-same-origin: a Page is never the person.
        sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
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
  const { page, target, search, set } = useRouteFields("page");
  const reading = useRead(contracts.roster, {}, { target });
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
              target={target.kind === "document" ? target.key : null}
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
