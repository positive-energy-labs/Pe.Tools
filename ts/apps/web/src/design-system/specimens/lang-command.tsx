/**
 * The one command list in both modes: ranked (the caller owns the query and hands in ranked,
 * capped groups, as One Find does) and filtered (cmdk narrows the rows, as a picker does).
 */
import { useState } from "react";

import { Command, type CommandGroup, type CommandItem } from "@pe/kit/lang/command";
import { EmptyState } from "@pe/kit/lang/empty";

import { SpecimenFrame } from "./recipe-grid";

const FIND: readonly CommandGroup[] = [
  {
    key: "commands",
    label: "Commands",
    items: [
      { value: "cmd:vg", label: "Visibility/Graphics", meta: "VG" },
      { value: "cmd:tl", label: "Thin Lines", meta: "TL" },
      { value: "cmd:sync", label: "Synchronize with Central", refusal: "Held for the person" },
    ],
  },
  {
    key: "views",
    label: "Views",
    items: [
      { value: "view:1", label: "Level 1 - Mechanical", aside: "Floor Plan" },
      { value: "view:2", label: "Level 2 - Mechanical", aside: "Floor Plan" },
      { value: "view:3", label: "M-101", aside: "Sheet" },
    ],
  },
  {
    key: "families",
    label: "Families",
    items: [{ value: "fam:1", label: "Supply Diffuser - Square", meta: "4 types" }],
  },
];

// Stand-in ranking: substring over the fixture, capped at two per group.
const rank = (query: string) =>
  FIND.map((group) => ({
    ...group,
    items: group.items
      .filter((item) => String(item.label).toLowerCase().includes(query.toLowerCase()))
      .slice(0, 2),
  }));

const PICK: readonly CommandGroup[] = [
  {
    key: "storage",
    label: "",
    items: ["String", "Integer", "Double", "ElementId"].map(
      (kind): CommandItem => ({ value: kind, label: kind }),
    ),
  },
];

export function LangCommandSpecimens() {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState("nothing yet");
  const pick = (item: CommandItem) => setPicked(item.value);
  return (
    <>
      <SpecimenFrame
        name="Command - ranked: caller owns the query, groups arrive ranked and capped"
        importPath="@pe/kit/lang/command"
      >
        <div className="flex max-w-md flex-col gap-2">
          <Command
            label="Find in Revit"
            placeholder="Find a command, view or family"
            groups={rank(query)}
            query={query}
            onQueryChange={setQuery}
            onPick={pick}
            onEscape={() => setPicked("escaped")}
            empty={
              <EmptyState story="filter" exit="clear the search">
                nothing matches
              </EmptyState>
            }
          />
          <span className="text-ink-2">last: {picked}</span>
        </div>
      </SpecimenFrame>
      <SpecimenFrame
        name="Command - filtered: the list narrows its own rows"
        importPath="@pe/kit/lang/command"
      >
        <div className="max-w-xs">
          <Command
            label="Storage type"
            placeholder="Storage type"
            groups={PICK}
            onPick={pick}
            empty={
              <EmptyState story="filter" exit="clear the search">
                no storage types match
              </EmptyState>
            }
          />
        </div>
      </SpecimenFrame>
    </>
  );
}
