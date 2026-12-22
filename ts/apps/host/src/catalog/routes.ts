import {
  catalogWorkCommands,
  catalogWorks,
  routeAddress,
  type HostWorkRegistration,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { defineRead } from "@pe/host-core/reads";
import { tools } from "@pe/product-catalog/actions";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { Effect } from "effect";
import { z } from "zod";
import { familiesAdmission, type RunAdmission } from "./families-admission.ts";

const workTools = Object.values(tools).flatMap((tool) =>
  "work" in tool && tool.work
    ? [{ spec: tool.work, name: tool.name, commands: tool.commands }]
    : [],
);

/** Pea's doors list every Work, including those whose edits need admission. */
export function createRouteRegistrations(run: RunAdmission): HostWorkRegistration[] {
  return workTools.map(({ spec, name }) => ({
    spec,
    ...(name === "families" ? { admit: familiesAdmission(run) } : {}),
  }));
}

// The catalog offers both pages without Work and Work without a page.
const routes = new Set([
  ...routeManifest.map(({ key }) => key),
  ...workTools.map(({ spec }) => spec.route),
  ...(Object.keys(catalogWorks) as (keyof typeof catalogWorks)[]),
]);

export const routeGraphReads = [...routes].map((key) => {
  const page = routeManifest.find((route) => route.key === key);
  const tool = workTools.find(({ spec }) => spec.route === key);
  const entries = tool
    ? Object.keys(tool.commands)
    : Object.entries(catalogWorkCommands)
        .filter(([, command]) => command.work.route === key)
        .map(([entry]) => entry);
  return defineRead({
    key: `route:${key}`,
    input: z.strictObject({}),
    run: () =>
      Effect.sync(() => ({
        key,
        fields: Object.fromEntries(
          (page ? Object.entries(routeAddress(page.key).fields) : []).map(([name, field]) => [
            name,
            { agent: field.agent, schema: z.toJSONSchema(field.schema, { io: "input" }) },
          ]),
        ),
        verbs: Object.fromEntries(
          entries.map((entry) => {
            const verb = linkedCatalog().entries.get(`command:${entry}`)?.discovery;
            if (!verb) throw Error(`Route ${key}: missing command schema for ${entry}`);
            return [entry, { entry, ...verb }];
          }),
        ),
      })),
  });
});
