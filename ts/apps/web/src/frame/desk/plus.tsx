import { useRef, useState } from "react";
import { ChevronLeft, Plus } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { Command, type CommandItem } from "@pe/kit/lang/command";
import { Popover, PopoverContent } from "@pe/kit/lang/popover";
import { pagesOf, type CapabilityCatalog, type PageCatalog } from "@pe/agent-contracts";
import { previousOf, useReading } from "#/host/resource-state";
import { useShellLine } from "#/shell/line-scope";
import { pageOpening } from "#/shell/page-opening";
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
type Row = CommandItem & ({ kind: "tool"; tool: Tool } | { kind: "doc"; tool: Tool; doc: DeskDoc });

/**
 * The plus at the desk's foot means one thing: add a Place. It is a two-step command picker:
 * the tool first, from the app bar's own list (`allTools`), then the document for tools that
 * need one. A tool already open on that document is picked as that Place, not opened twice.
 */
export function DeskPlus({ docs, onWhole }: { docs: readonly DeskDoc[]; onWhole?: () => void }) {
  const line = useShellLine();
  // The plus lists builtin tools and Pod Pages only (owner ruling 9, 2026-11-30).
  const catalog = useReading<CapabilityCatalog>({ kind: "capabilities" });
  const tools = plusTools(line.allTools, previousOf(catalog));
  const [open, setOpen] = useState(false);
  const [chosenTool, setChosenTool] = useState<Tool | null>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const picked = useRef(false);
  const close = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setChosenTool(null);
      // A dismissal gives focus back to the plus; a pick leaves it to what it opened.
      if (!picked.current)
        requestAnimationFrame(() => anchor.current?.querySelector("button")?.focus());
    }
    picked.current = false;
  };
  const items: Row[] = chosenTool
    ? docs.map((doc) => ({
        kind: "doc",
        tool: chosenTool,
        doc,
        value: `${toolKey(chosenTool)}|${doc.key}`,
        label: doc.title,
        sub: `${doc.revit} · ${doc.family ? "family" : "project"}`,
        refusal: toolRefusal(chosenTool.name, chosenTool.needs, doc),
      }))
    : tools.map((tool) => ({
        kind: "tool",
        tool,
        value: toolKey(tool),
        label: tool.name,
        sub:
          [tool.page ? "Page" : null, needsDocument(tool) ? "then its document" : null]
            .filter(Boolean)
            .join(" · ") || undefined,
      }));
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
      <Popover open={open} onOpenChange={close}>
        <PopoverContent
          anchor={anchor.current ?? undefined}
          side="top"
          aria-label="Add a Place"
          className="flex w-[min(20rem,var(--available-width))] flex-col overflow-hidden p-1"
        >
          <Command<Row>
            key={chosenTool ? toolKey(chosenTool) : "tools"}
            label="Add a Place"
            autoFocus
            maxHeight="min(24rem, 60dvh)"
            header={
              chosenTool ? (
                <div className="flex items-center gap-1 px-1 pb-0.5">
                  <Button
                    kind="quiet"
                    icon={ChevronLeft}
                    label="Back to tools"
                    onClick={() => setChosenTool(null)}
                  >
                    {chosenTool.name}
                  </Button>
                </div>
              ) : null
            }
            groups={[{ key: chosenTool ? "docs" : "tools", label: "", items }]}
            empty={chosenTool ? "No document is open in Revit" : "No tool is available"}
            footer={
              chosenTool && onWhole ? (
                <Button
                  kind="quiet"
                  label="Open a document in Revit, on the whole desk"
                  onPress={onWhole}
                >
                  Open in Revit…
                </Button>
              ) : null
            }
            onEscape={() => (chosenTool ? setChosenTool(null) : close(false))}
            onPick={(row) => {
              if (row.kind === "tool") {
                const auto =
                  !needsDocument(row.tool) ||
                  (!!row.tool.page && !!pageOpening(row.tool.page, previousOf(catalog), docs));
                if (!auto) {
                  setChosenTool(row.tool);
                  return;
                }
              }
              picked.current = true;
              line.openTool(
                row.tool.route,
                row.kind === "doc" ? row.doc.key : undefined,
                row.tool.page,
                "plus",
              );
              close(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </span>
  );
}
