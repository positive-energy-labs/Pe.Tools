import type { CapabilityCatalog } from "@pe/agent-contracts";
/** The Pages in a capability catalogue: a Page row's open URL is `/pages/<slug>/`, the slug the subject names. */
export const pagesOf = (catalog: CapabilityCatalog | undefined) =>
  (catalog?.capabilities ?? []).flatMap((row) => {
    const slug =
      row.kind === "page"
        ? /^\/pages\/([^/]+)\//.exec(row.projection?.openUrl ?? "")?.[1]
        : undefined;
    return slug
      ? [
          {
            slug: decodeURIComponent(slug),
            title: row.title,
            needs: row.projection?.pageNeeds ?? ("none" as const),
          },
        ]
      : [];
  });
