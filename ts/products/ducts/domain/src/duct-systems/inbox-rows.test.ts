import { expect, test } from "vite-plus/test";
import { snapshot } from "../test-fixture.ts";
import { designOf } from "../test-design.ts";
import { elementSubject } from "../work-subject.ts";
import { inboxRows } from "./inbox-rows.ts";

test("a value Pea staged is shown once, by its own cell, and never repeated as an Inbox row", () => {
  const doc = designOf({
    roles: {
      [elementSubject(snapshot.nodes[0]!)]: { edit: { by: "pea", value: { role: "fan" } } },
    },
    catalogs: { "RT-DOAS|Vertical-A": { edit: { by: "pea", value: { table: "SD5-9" } } } },
  });
  const input = { snapshot, scope: null, findings: [], flows: {}, equipmentFlows: {} };
  const write = { edit: 0, esp: 0 };
  const titles = (work: typeof doc | null) =>
    Object.values(inboxRows({ ...input, doc: work, write }))
      .flat()
      .map(({ title }) => title);
  expect(titles(doc)).toEqual(titles(null));
});
