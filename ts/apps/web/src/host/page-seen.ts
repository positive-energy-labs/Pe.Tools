import { pageKeyOf } from "@pe/host-contracts/agent";
import type { useSurfaceHost } from "#/navigation/surface-host";
import { peClient } from "./pe-client";

/**
 * The host log's Page line from the person's side: this surface opened the Page, its document
 * loaded, or it refused. A courtesy record: a lost report changes nothing the person sees.
 */
export function reportPageSeen(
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
