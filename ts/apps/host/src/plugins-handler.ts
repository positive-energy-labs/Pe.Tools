import { StateUnavailable } from "@pe/host-contracts/kinds";
import { matchPeRoute } from "@pe/mcps/product-catalog";
import { peRoutes } from "@pe/mcps/product-catalog";
import type { createContributionContent } from "./content-catalog.ts";

/** Served behind `servePeRoute`: the route matched and its input parsed before this runs. */
export function createPluginsHandler(
  content: ReturnType<typeof createContributionContent>,
  publishCatalog = async () => {},
) {
  return async (
    request: Request,
    _context?: unknown,
    matched?: { readonly id: string; readonly params: Record<string, string> },
  ) => {
    await content.lifecycle.ready;
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    try {
      await content.lifecycle.requireReadableChoices();
    } catch (error) {
      if (error instanceof StateUnavailable)
        return json({ error: "Could not read your saved Pod choices. Try again shortly." }, 503);
      throw error;
    }
    if (request.method === "GET") {
      if (!content.lifecycle.initialized()) await content.lifecycle.refresh();
      else content.lifecycle.requestRefresh();
      return json(content.lifecycle.inventory());
    }
    await content.lifecycle.refresh();
    const id =
      matched?.params.id ?? matchPeRoute(request.method, new URL(request.url).pathname)!.params.id;
    if (!content.lifecycle.inventory().some((p) => p.id === id))
      return json({ error: "Unknown plugin" }, 404);
    // A Pod's folder is the user's; only its activation is host state, and PUT is its one door.
    const { enabled } = peRoutes["plugin.update"].body.parse(await request.json());
    await content.lifecycle.setEnabled(id, enabled);
    await content.settled();
    await publishCatalog();
    return json(content.lifecycle.inventory());
  };
}
