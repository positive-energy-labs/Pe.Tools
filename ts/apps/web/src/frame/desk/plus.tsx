import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import type { Node } from "@pe/ui/list";
import { Button } from "@pe/ui/write";
import { pagesOf, type CapabilityCatalog, type PageCatalog } from "@pe/agent-contracts";
import { previousOf, useReading } from "#/work/host-reading";
import { useShellLine } from "../line-scope";
import { pageOpening } from "#/shell/page-opening";
import { Picker, type PickRow } from "../line-slots";
import { glyph } from "./desk";
import { toolRefusal, type DeskDoc } from "./model";

/** A builtin tool, or a Pod Page (ADR 0062: a Page is a tool; its slug is the subject it opens on). */
type Tool = ReturnType<typeof useShellLine>["allTools"][number] & { page?: string };
/** The plus's first rung: the app bar's tools, then each Pod Page as a tool of its own. */
const plusTools = (builtins: readonly Tool[], catalog: PageCatalog | undefined): Tool[] => [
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
const needsDocument = (tool: Pick<Tool, "needs">) =>
  tool.needs === "document" || tool.needs === "project" || tool.needs === "family";
const toolKey = (tool: Tool) => (tool.page ? `page:${tool.page}` : tool.route);
/**
 * The plus at the desk's foot means one thing: add a Place. One picker over the app bar's own list
 * (`allTools`): a tool that opens at once is a row; one that needs a document is a head whose rows
 * are the open documents. A tool already open on that document is picked as that Place, not
 * opened twice.
 */
export function DeskPlus({ docs, onWhole }: { docs: readonly DeskDoc[]; onWhole?: () => void }) {
  const line = useShellLine();
  // The plus lists builtin tools and Pod Pages only (owner ruling 9, 2026-11-30).
  const catalog = useReading<CapabilityCatalog>({ kind: "capabilities" });
  const tools = plusTools(line.allTools, previousOf(catalog));
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const opens = (tool: Tool, doc?: DeskDoc) => () =>
    line.openTool(tool.route, doc?.key, tool.page, "plus");
  const auto = (tool: Tool) =>
    !needsDocument(tool) || (!!tool.page && !!pageOpening(tool.page, previousOf(catalog), docs));
  const rows: Node<PickRow>[] = tools.map((tool) => ({
    key: toolKey(tool),
    item: auto(tool)
      ? { label: tool.name, sub: tool.page ? "Page" : undefined, run: opens(tool) }
      : {
          label: tool.name,
          sub: [tool.page && "Page", "then its document"].filter(Boolean).join(" · "),
        },
    children: auto(tool)
      ? undefined
      : docs.map((doc) => ({
          key: `${toolKey(tool)}|${doc.key}`,
          item: {
            label: doc.title,
            sub: `${doc.revit} · ${doc.family ? "family" : "project"}`,
            refusal: toolRefusal(tool.name, tool.needs, doc),
            run: opens(tool, doc),
          },
        })),
  }));
  return (
    <span ref={anchor} data-desk-plus="">
      <Button
        kind="quiet"
        icon={glyph(Plus)}
        iconOnly
        pressed={open || undefined}
        label="Add a Place: a tool, then its document"
        aria-haspopup="listbox"
        aria-expanded={open}
        onPress={() => setOpen(!open)}
      />
      <Picker
        open={open}
        onClose={() => setOpen(false)}
        label="Add a Place"
        source={anchor}
        rows={[
          ...rows,
          ...(onWhole
            ? [{ key: "revit", item: { label: "Open a document in Revit…", run: onWhole } }]
            : []),
        ]}
      />
    </span>
  );
}
