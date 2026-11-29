import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { useShellLine } from "#/shell/line-scope";
import { toolRefusal, type DeskDoc } from "./model";

type Tool = ReturnType<typeof useShellLine>["allTools"][number];
type Row = { kind: "tool"; tool: Tool } | { kind: "doc"; tool: Tool; doc: DeskDoc };

/** A tool asks for a document only when its own declaration needs one (`needs`); a host or
 *  session tool opens at once, on no document. */
const needsDocument = (tool: Tool) =>
  tool.needs === "document" || tool.needs === "project" || tool.needs === "family";

/**
 * The plus at the desk's foot means one thing: add a Place. It is a ladder: the tool first, from
 * the app bar's own list (`allTools`), then the document, a rung that appears only for a tool that
 * needs one. A tool already open on that document is picked as that Place, not opened twice.
 */
export function DeskPlus({ docs, onWhole }: { docs: readonly DeskDoc[]; onWhole?: () => void }) {
  const line = useShellLine();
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
    row.doc.places.find((place) => place.tab.route === row.tool.route);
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
        keyOf={(row) => (row.kind === "tool" ? row.tool.route : `${row.tool.route}|${row.doc.key}`)}
        labelOf={(row) => (row.kind === "tool" ? row.tool.name : row.doc.title)}
        levels={[
          {
            label: "Tool",
            items: () => line.allTools.map((tool) => ({ kind: "tool" as const, tool })),
            ends: (row) => row.kind === "tool" && !needsDocument(row.tool),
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
                sub: needsDocument(row.tool) ? "then its document" : undefined,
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
          else line.openTool(row.tool.route, row.kind === "doc" ? row.doc.key : undefined);
        }}
      />
    </span>
  );
}
