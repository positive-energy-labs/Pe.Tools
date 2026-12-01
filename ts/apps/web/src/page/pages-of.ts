import { pageSlugOf, type CapabilityCatalog } from "@pe/agent-contracts";
/** The Pages in a capability catalogue: a Page row's key names its slug, the slug the subject names. */
export const pagesOf = (catalog: CapabilityCatalog | undefined) =>
  (catalog?.capabilities ?? []).flatMap((row) => {
    const slug = row.kind === "page" ? pageSlugOf(row.key) : null;
    return slug
      ? [
          {
            slug,
            title: row.title,
            needs: row.projection?.pageNeeds ?? ("none" as const),
          },
        ]
      : [];
  });
