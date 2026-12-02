import { pageAddress, pageKeyOf, shellBasisSchema } from "@pe/agent-contracts";
import { runtimeFrameUrl } from "@pe/web-kernel/host/runtime";
import { useEffect, useRef, useState } from "react";
import { nameOf } from "@pe/web-kernel/route/typed-route";
import { useSurfaceHost } from "#/navigation/surface-host";
import type { PageContext } from "./route";
import { useShellNavigation } from "#/shell/places-navigation";
import { peClient } from "#/host/pe-client";

/**
 * The host log's Page line from the person's side: this surface opened the Page, its document
 * loaded, or it refused. A courtesy record: a lost report changes nothing the person sees.
 */
function reportSeen(
  slug: string,
  surface: ReturnType<typeof useSurfaceHost>["surface"],
  stage: "opened" | "loaded" | "refused",
  code?: string,
) {
  const page = pageKeyOf(slug);
  if (!page) return;
  peClient
    .response("page.seen", { body: { page, surface, stage, ...(code ? { code } : {}) } })
    .catch(() => undefined);
}

/**
 * What a framed Page posts to the app (ADR 0062, the Page frame contract). A closed union: a later
 * kind (a size, for a Page drawn in a reply) is a new member, never a new channel.
 */
export type PageFrameMessage = {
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
export function PageFrame({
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
    let active = true;
    const current = () => active && frame.current === viewer && viewer?.contentWindow === source;
    // Only this frame's own window speaks for this Page; the sandboxed Page has an opaque origin.
    const hear = (event: MessageEvent) => {
      if (!viewer || !source || event.source !== source || !current()) return;
      const { data } = event;
      if (data?.pe === "page" && data.kind === "show-place" && typeof data.place === "string") {
        const revision = shellBasisSchema.safeParse(data.revision);
        if (revision.success) void showPlace.current?.(data.place, revision.data, current);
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
        const native = (
          window as Window & {
            chrome?: { webview?: { postMessage(message: { kind: "pe.focus-return" }): void } };
          }
        ).chrome?.webview;
        native?.postMessage({ kind: "pe.focus-return" });
      }
    };
    window.addEventListener("message", hear);
    return () => {
      active = false;
      window.removeEventListener("message", hear);
    };
  }, [src, surface, slug, target]);
  return (
    <>
      {refusal && (
        <p
          role="alert"
          data-refusal-code={refusal.code}
          className="bg-destructive/10 text-destructive px-3 py-2 text-sm whitespace-pre-wrap"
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

export function PageBody({ ctx }: { ctx: PageContext }) {
  const page = ctx.page.read();
  const slug = nameOf(page.page);
  const target = ctx.target?.kind === "document" ? ctx.target.key : null;
  if (!slug) return <p role="status">Choose a Page.</p>;
  return <PageFrame slug={slug} target={target} query={page.query} fragment={page.fragment} />;
}
