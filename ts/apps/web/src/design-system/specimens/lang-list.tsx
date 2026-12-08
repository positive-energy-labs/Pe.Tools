import { MoreHorizontal } from "lucide-react";

import { Button } from "@pe/kit/lang/button";
import {
  ListView,
  PlainList,
  Row,
  RowGroupHead,
  listColumns,
  rowRecipe,
  useList,
} from "@pe/kit/lang/list";
import { RevitTarget } from "@pe/kit/lang/revit-target";

import { RecipeGrid, SpecimenFrame } from "./recipe-grid";

const VAST_ROWS = Array.from({ length: 2000 }, (_, index) => ({
  key: String(index),
  name: `Row ${index + 1}`,
  damage: index % 10 === 0 ? "unpreviewed" : undefined,
}));
const MEASURES = listColumns({
  total: { kind: "number", priority: 0 },
  extra: { kind: "number", priority: 2 },
});
const measures = (
  <>
    <span {...MEASURES.total}>123.4</span>
    <span {...MEASURES.extra}>0.125</span>
  </>
);
const KINDS = ["String", "Integer", "Double", "ElementId"];
const common = {
  items: KINDS,
  keyOf: (k: string) => k,
  row: (k: string) => ({ label: k }),
};

export function LangListSpecimens() {
  const vast = useList({
    items: VAST_ROWS,
    keyOf: (item) => item.key,
    search: (item) => ({ text: [item.name] }),
    groups: { of: (item) => `Section ${Math.floor(Number(item.key) / 500) + 1}` },
    initialState: { selected: ["1200"] },
  });
  const plain = useList({ ...common, search: (kind) => ({ text: [kind] }) });
  return (
    <>
      <SpecimenFrame name="ListView · 2000 virtualized rows" importPath="@pe/kit/lang/list">
        <ListView
          list={vast}
          aria-label="2000 rows"
          maxHeight="calc(var(--item-h) * 12)"
          columns={{ label: "Name", meta: measures }}
          row={(item) => ({
            label: `${item.name}: a long run title across a narrow pane`,
            damage: item.damage,
            meta: measures,
          })}
          empty={{ message: "No rows", exit: "Clear search" }}
        />
      </SpecimenFrame>
      <SpecimenFrame name="PlainList" importPath="@pe/kit/lang/list">
        <PlainList
          list={plain}
          aria-label="storage types"
          row={common.row}
          empty={{ message: "No storage types", exit: "Read a family" }}
        />
      </SpecimenFrame>
      <RecipeGrid
        name="Row"
        importPath="@pe/kit/lang/list"
        recipe={rowRecipe}
        render={(props) => (
          <div className="flex w-64 flex-col">
            <RowGroupHead label="states" count={6} />
            <Row label="rest" meta="meta" lines={props.lines === "2" ? 2 : 1} sub="second line" />
            <Row label="cursor" cursor />
            <Row label="A long row title stays readable in a narrow pane" meta={measures} />
            <Row label="selected" selected />
            <RevitTarget scope={{ document: null, source: "fixture" }}>
              <Row label="Revit target (fixture: actions refuse)" revit={[42]} />
            </RevitTarget>
            <Row label="active" active />
            <Row label="pending" pending />
            <Row label="failed" failed />
            <Row label="refused" refusal="read-only in Revit" />
            <Row
              label="verbs take the meta slot on hover"
              meta="3m"
              actions={<Button icon={MoreHorizontal} label="Row actions" />}
            />
            <Row
              label="Running command"
              persistentActions
              actions={<Button label="Stop command">Stop</Button>}
            />
          </div>
        )}
      />
    </>
  );
}
