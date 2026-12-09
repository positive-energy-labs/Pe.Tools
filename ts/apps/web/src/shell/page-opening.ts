import { pagesOf, soleOpening, type PageCatalog } from "@pe/agent-contracts";

/**
 * The document a Page opener records for a Page opened with no target (ADR 0062 rule 5): the sole
 * open document its declared need accepts, or none. A Page the catalogue does not list needs none.
 * Before the catalogue arrives the need is unknown, which is not "none": it opens as a Page that
 * needs a document would, so an early link or Pea open never drops the sole document.
 */
export const pageOpening = (
  slug: string,
  catalog: PageCatalog | undefined,
  open: readonly { key: string; family: boolean }[],
) =>
  soleOpening(
    catalog === undefined
      ? "document"
      : (pagesOf(catalog).find((page) => page.slug === slug)?.needs ?? "none"),
    open,
  );
