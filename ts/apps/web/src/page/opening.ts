import { soleOpening, type CapabilityCatalog, type DocumentKey } from "@pe/agent-contracts";
import { useEnvironmentAccess } from "#/host/environment-state";
import { inventoryOf, previousOf, useInventory, useReading } from "#/host/resource-state";
import { pagesOf } from "./pages-of";

/** The open documents an inventory reports, as the opener rule reads them. */
const openDocumentsOf = (sessions: ReturnType<typeof inventoryOf>) =>
  sessions.flatMap((session) =>
    (session.openDocuments ?? []).flatMap((doc) =>
      doc.key ? [{ key: doc.key, family: doc.isFamilyDocument }] : [],
    ),
  );

/**
 * The document a Page opener records for a Page opened with no target (ADR 0062 rule 5): the sole
 * open document its declared need accepts, or none. A Page the catalogue does not list needs none.
 * Before the catalogue arrives the need is unknown, which is not "none": it opens as a Page that
 * needs a document would, so an early link or Pea open never drops the sole document.
 */
export const pageOpening = (
  slug: string,
  catalog: CapabilityCatalog | undefined,
  open: readonly { key: string; family: boolean }[],
) =>
  soleOpening(
    catalog === undefined
      ? "document"
      : (pagesOf(catalog).find((page) => page.slug === slug)?.needs ?? "none"),
    open,
  );

export function usePageOpening() {
  const { remote } = useEnvironmentAccess();
  const inventory = useInventory(remote);
  const catalog = useReading<CapabilityCatalog>({ kind: "capabilities" });
  const roster = previousOf(inventory)?.sessions;
  const capabilities = previousOf(catalog);
  return {
    roster,
    choose: (slug: string) =>
      pageOpening(slug, capabilities, openDocumentsOf(inventoryOf(roster ?? []))),
  };
}

/** Follow waits for the declaration in the content homes of the Place's document. */
export function usePageNeed(slug: string | undefined, document: DocumentKey | null | undefined) {
  const catalog = useReading<CapabilityCatalog>(
    slug && document ? { kind: "capabilities", doc: document } : null,
  );
  return catalog.state === "ready"
    ? pagesOf(catalog.observation).find((page) => page.slug === slug)?.needs
    : undefined;
}
