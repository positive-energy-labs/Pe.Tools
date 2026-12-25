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

export function createRouteRegistrations(run: RunAdmission): HostWorkRegistration[] {
  return workTools.map(({ spec, name }) => ({
    spec,
    ...(name === "families" ? { admit: familiesAdmission(run) } : {}),
  }));
}

const routes = new Set([
  ...routeManifest.map(({ key }) => key),
  ...workTools.map(({ spec }) => spec.route),
  ...(Object.keys(catalogWorks) as (keyof typeof catalogWorks)[]),
]);

function compactSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactSchema);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "$schema" || (key === "additionalProperties" && entry === false)) continue;
    out[key] = compactSchema(entry);
  }
  return out;
}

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
            {
              ...(field.agent ? { agent: field.agent } : {}),
              schema: compactSchema(z.toJSONSchema(field.schema, { io: "input" })),
            },
          ]),
        ),
        verbs: Object.fromEntries(
          entries.map((entry) => {
            const verb = linkedCatalog().entries.get(`command:${entry}`)?.discovery;
            if (!verb) throw Error(`Route ${key}: missing command schema for ${entry}`);
            const { title: _title, input, ...rest } = verb;
            return [entry, { ...rest, input: compactSchema(input) }];
          }),
        ),
      })),
  });
});
