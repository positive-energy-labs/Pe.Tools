import { pageKeyOf } from "@pe/host-contracts/agent";
import type { useSurfaceHost } from "#/navigation/surface-host";
import { peClient } from "./pe-client";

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
