import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { routeAddress, type CapabilityCatalog } from "@pe/agent-contracts";
import { nameOf } from "@pe/web-kernel/route/typed-route";
import { previousOf, useReading } from "#/host/resource-state";
import { useShellLine } from "#/shell/line-scope";
import { pagesOf } from "#/page/pages-of";
import { pageOpening } from "#/page/opening";
import { toolRefusal, type DeskDoc } from "./model";

/** A builtin tool, or a Pod Page (ADR 0062: a Page is a tool; its slug is the subject it opens on). */
type Tool = ReturnType<typeof useShellLine>["allTools"][number] & { page?: string };
/** The plus's first rung: the app bar's tools, then each Pod Page as a tool of its own. */
export const plusTools = (
  builtins: readonly Tool[],
  catalog: CapabilityCatalog | undefined,
): Tool[] => [
  ...builtins,
  ...pagesOf(catalog).map((page) => ({
    route: "page" as const,
    name: page.title || page.slug,
    // A Page's "none" is a route's "nothing": it opens at once, on no document.
    needs: page.needs === "none" ? ("nothing" as const) : page.needs,
    page: page.slug,
  })),
];
/** A tool asks for a document only when its own declaration needs one (`needs`); a host or
 *  session tool, or a Page that declares no need, opens at once, on no document. */
export const needsDocument = (tool: Pick<Tool, "needs">) =>
  tool.needs === "document" || tool.needs === "project" || tool.needs === "family";
const toolKey = (tool: Tool) => (tool.page ? `page:${tool.page}` : tool.route);
/** The Page a Place shows, from its link's `page` subject. */
const pageOfLink = (link: string) =>
  nameOf(
    routeAddress("page").read(
      Object.fromEntries(new URL(link, "http://place.invalid").searchParams),
    ).page.page,
  );
type Row = { kind: "tool"; tool: Tool } | { kind: "doc"; tool: Tool; doc: DeskDoc };

/**
 * The plus at the desk's foot means one thing: add a Place. It is a ladder: the tool first, from
 * the app bar's own list (`allTools`), then the document, a rung that appears only for a tool that
 * needs one. A tool already open on that document is picked as that Place, not opened twice.
 */
export function DeskPlus({ docs, onWhole }: { docs: readonly DeskDoc[]; onWhole?: () => void }) {
  const line = useShellLine();
  // The plus lists builtin tools and Pod Pages only (owner ruling 9, 2026-11-30).
  const catalog = useReading<CapabilityCatalog>({ kind: "capabilities" });
  const tools = plusTools(line.allTools, previousOf(catalog));
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const picked = useRef(false);
  const close = (next: boolean) => {
    setOpen(next);
    // A dismissal gives focus back to the plus; a pick leaves it to what it opened.
    if (!next && !picked.current)
      requestAnimationFrame(() => anchor.current?.querySelector("button")?.focus());
    picked.current = false;
  };
  const placeOn = (row: Extract<Row, { kind: "doc" }>) =>
    row.doc.places.find(
      (place) =>
        place.tab.route === row.tool.route &&
        (!row.tool.page || pageOfLink(place.tab.link) === row.tool.page),
    );
  return (
    <span ref={anchor} data-desk-plus="">
      <Button
        kind="quiet"
        icon={Plus}
        pressed={open || undefined}
        label="Add a Place: a tool, then its document"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => close(!open)}
      />
      <ListPopup<Row>
        anchor="caret"
        caret={anchor.current}
        side="top"
        purpose="picker"
        open={open}
        onOpenChange={close}
        aria-label="Add a Place"
        keyOf={(row) =>
          row.kind === "tool" ? toolKey(row.tool) : `${toolKey(row.tool)}|${row.doc.key}`
        }
        labelOf={(row) => (row.kind === "tool" ? row.tool.name : row.doc.title)}
        levels={[
          {
            label: "Tool",
            items: () => tools.map((tool) => ({ kind: "tool" as const, tool })),
            // A Page with one document that fits opens on it at once (ADR 0062 rule 5).
            ends: (row) =>
              row.kind === "tool" &&
              (!needsDocument(row.tool) ||
                (!!row.tool.page && !!pageOpening(row.tool.page, previousOf(catalog), docs))),
          },
          {
            label: "Document",
            items: ([pick]) =>
              pick?.kind === "tool"
                ? docs.map((doc) => ({ kind: "doc", tool: pick.tool, doc }))
                : [],
            note: "No document is open in Revit",
          },
        ]}
        empty="No tool is available"
        maxHeight="min(24rem, 60dvh)"
        footer={(level) =>
          level === 1 && onWhole ? (
            <Button
              kind="quiet"
              label="Open a document in Revit, on the whole desk"
              onPress={onWhole}
            >
              Open in Revit…
            </Button>
          ) : null
        }
        row={(row) =>
          row.kind === "tool"
            ? {
                label: row.tool.name,
                sub:
                  [
                    row.tool.page ? "Page" : null,
                    needsDocument(row.tool) ? "then its document" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || undefined,
              }
            : {
                label: row.doc.title,
                sub: `${row.doc.revit} · ${row.doc.family ? "family" : "project"}`,
                aside: placeOn(row) ? "on the desk" : undefined,
                refusal: toolRefusal(row.tool.name, row.tool.needs, row.doc),
              }
        }
        onPick={(row) => {
          picked.current = true;
          const place = row.kind === "doc" ? placeOn(row) : undefined;
          if (place) line.select(place.tab);
          else
            line.openTool(
              row.tool.route,
              row.kind === "doc" ? row.doc.key : undefined,
              row.tool.page,
            );
        }}
      />
    </span>
  );
}
