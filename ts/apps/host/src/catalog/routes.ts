import {
  PARAMETER_VALUES_ROUTE,
  parameterValuesDocSchema,
  builtinCommands,
  catalogWorkCommands,
  catalogWorks,
  routeAddress,
  type HostWorkRegistration,
} from "@pe/host-contracts/agent";
import { routeManifest } from "@pe/host-contracts/agent/route-manifest";
import { defineRead } from "@pe/host-core/reads";
import { tools } from "@pe/product-catalog/actions";
import { hostActions } from "@pe/product-catalog/actions";
import { Effect } from "effect";
import { z } from "zod";
import { settingsWorkRefusal } from "../settings-file-work.ts";
import { familiesAdmission, type RunAdmission } from "./families-admission.ts";

const parameters = {
  route: PARAMETER_VALUES_ROUTE,
  title: "Parameter values",
  scopeKind: "document",
  description:
    "Shared type and instance edits. Use sheet.plan and sheet.apply with the Work handle and canonical targets. Read sheet.written for put-back.",
  schema: parameterValuesDocSchema,
  editable: [["targets", "*"], ["putBack"]],
  finds: ["stage", "parameter", "sheet", "family type"],
} as const;

const workTools = [
  {
    spec: parameters,
    name: parameters.route,
    commands: Object.fromEntries(
      Object.entries(builtinCommands).filter(([key]) => key.startsWith("sheet.")),
    ),
  },
  ...Object.values(tools).flatMap((tool) =>
    "work" in tool && tool.work
      ? [{ spec: tool.work, name: tool.name, commands: tool.commands }]
      : [],
  ),
];

export function createRouteRegistrations(run: RunAdmission): HostWorkRegistration[] {
  return workTools.map(({ spec, name }) => ({
    spec,
    ...(name === "families" ? { admit: familiesAdmission(run) } : {}),
    ...(name === "settings" ? { refuses: settingsWorkRefusal } : {}),
  }));
}

const routes = new Set([
  ...routeManifest.map(({ key }) => key),
  ...workTools.map(({ spec }) => spec.route),
  ...(Object.keys(catalogWorks) as (keyof typeof catalogWorks)[]),
]);

const compactSchema = (schema: unknown): unknown =>
  JSON.parse(
    JSON.stringify(schema, (key, value) =>
      key === "$schema" || (key === "additionalProperties" && value === false) ? undefined : value,
    ),
  );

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
              agent: field.agent,
              schema: compactSchema(z.toJSONSchema(field.schema, { io: "input" })),
            },
          ]),
        ),
        verbs: Object.fromEntries(
          entries.map((entry) => {
            const verb = hostActions[entry as keyof typeof hostActions];
            if (!verb) throw Error(`Route ${key}: missing command schema for ${entry}`);
            return [
              entry,
              {
                key: "op:" + entry,
                description: verb.says,
                needs: verb.needs,
                effect: verb.effect,
                input: compactSchema(z.toJSONSchema(verb.input)),
              },
            ];
          }),
        ),
      })),
  });
});
