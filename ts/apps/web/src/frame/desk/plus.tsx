import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import type { Node } from "@pe/ui/list";
import { Button } from "@pe/ui/write";
import { pagesOf, type CapabilityCatalog, type PageCatalog } from "@pe/host-contracts/agent";
import { previousOf, useResourceReading } from "#/host/environment-state";
import { useShellLine } from "../line-scope";
import { Picker, type PickRow } from "../line-slots";
import { glyph } from "#/frame/glyph";
import { toolRefusal, type DeskDoc } from "./model";

type Tool = ReturnType<typeof useShellLine>["allTools"][number] & { page?: string };
const plusTools = (builtins: readonly Tool[], catalog: PageCatalog | undefined): Tool[] => [
  ...builtins,
  ...pagesOf(catalog).map((page) => ({
    route: "page" as const,
    name: page.title || page.slug,
    needs: page.needs === "none" ? ("nothing" as const) : page.needs,
    page: page.slug,
  })),
];
const needsDocument = (tool: Pick<Tool, "needs">) =>
  tool.needs === "document" || tool.needs === "project" || tool.needs === "family";
const toolKey = (tool: Tool) => (tool.page ? `page:${tool.page}` : tool.route);
export function DeskPlus({ docs, onWhole }: { docs: readonly DeskDoc[]; onWhole?: () => void }) {
  const line = useShellLine();
  const catalog = useResourceReading<CapabilityCatalog>({ kind: "capabilities" });
  const tools = plusTools(line.allTools, previousOf(catalog));
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const opens = (tool: Tool, doc?: DeskDoc) => () =>
    line.openTool(tool.route, doc?.key, tool.page, "plus");
  const rows: Node<PickRow>[] = tools.map((tool) => ({
    key: toolKey(tool),
    item: !needsDocument(tool)
      ? { label: tool.name, sub: tool.page ? "Page" : undefined, run: opens(tool) }
      : {
          label: tool.name,
          sub: [tool.page && "Page", "then its document"].filter(Boolean).join(" · "),
        },
    children: needsDocument(tool)
      ? docs.map((doc) => ({
          key: `${toolKey(tool)}|${doc.key}`,
          item: {
            label: doc.title,
            sub: `${doc.revit} · ${doc.family ? "family" : "project"}`,
            refusal: toolRefusal(tool.name, tool.needs, doc),
            run: opens(tool, doc),
          },
        }))
      : undefined,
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
