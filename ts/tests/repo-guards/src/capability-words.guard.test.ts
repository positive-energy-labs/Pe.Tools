import { expect, test } from "vite-plus/test";
import { buildCapabilities } from "@pe/product-catalog/capability-rows";
import { catalogWorkSpecs } from "../../../apps/host/src/catalog-work-actions.ts";
import { createRouteRegistrations } from "../../../apps/host/src/catalog/routes.ts";
import { builtinPeaSkillSnapshots } from "../../../apps/host/src/catalog/skill-publication.ts";
import { scriptSourceRevision } from "../../../apps/host/src/script-revision.ts";

const WHERE = `
Pea finds a door by the words a coworker types, so every door needs a plain title and search terms.
Write them where the door is declared:
  C# operation        Title = "Restart Revit", Finds = ["restart", "crashed", ...] in its [Op(...)]
  host-local operation displayName and searchTerms beside its schema
  command              title and finds on the Command
  skill                a "finds: word, phrase, ..." line under description in SKILL.md
  page                 aliases in ts/packages/host-contracts/src/agent/route-manifest.ts
  Work document        finds on its RouteStateSpec (a product: work.finds)
A title is what the door does in a coworker's words, never its key. Search terms are what the person
wants ("frozen", "did it save"), not our names for it.`;

test("every door Pea can find has a plain title and search terms", () => {
  const unbound = (() => {
    throw new Error("this guard builds the catalog without a host");
  }) as never;
  const rows = buildCapabilities(
    {
      ops: [],
      routes: [
        ...createRouteRegistrations(unbound).map(({ spec }) => spec),
        ...Object.values(catalogWorkSpecs),
      ],
      packages: [],
      skills: builtinPeaSkillSnapshots(),
    },
    scriptSourceRevision,
  );
  const problems = rows.flatMap((row) => {
    const name = row.key.replace(/^[a-z-]+:/, "");
    return [
      ...(row.title === row.key || row.title === name
        ? [`${row.key} has its key as its title`]
        : []),
      ...(row.finds?.length ? [] : [`${row.key} has no search terms`]),
    ];
  });
  expect(problems, WHERE).toEqual([]);
});
