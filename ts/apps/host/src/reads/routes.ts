import {
  graphRouteIds,
  nativeDispatchDeclaration,
  readRegistry,
  type HostReadRegistry,
} from "../command-registry.ts";
import { productReads } from "../product-executors.generated.ts";
import { routeRegistry } from "../routes.generated.ts";
import { valueReadRequest, type DocumentRef, type HostRouteModule } from "@pe/agent-contracts";
import {
  evaluate,
  fingerprint,
  type InputPort,
  type Read,
} from "@pe/host-internal/reads/evaluator";
import { SHELL_TIMELINE_READ } from "@pe/agent-contracts";
import { shellTimelineRead } from "./shell-timeline.ts";
import type { Publication, Publications } from "./publications.ts";
import { withTimelineCaller, workTimelineRead } from "./work-timeline.ts";
import { WORK_TIMELINE_READ, admittedRouteEntries, type WorkAuthor } from "@pe/agent-contracts";
import { z } from "zod";
import { linkedCatalog } from "@pe/mcps/product-catalog";
import { read } from "@pe/host-internal/read-graph";
import { FINDINGS_DOORS, findingsGuide, findingsCommands } from "@pe/agent-contracts/slots";

/** The host joins the wire's entry keys; no executable route code reaches Pea. */
export function projectRouteRead(module: Pick<HostRouteModule, "data" | "schemas">) {
  const { data, schemas } = module;
  const catalog = linkedCatalog().entries;
  return {
    ...data,
    // Kernel doors are available on every route, never declared or placed by the route.
    findings: Object.fromEntries(
      Object.values(FINDINGS_DOORS).map((entry) => {
        const command = findingsCommands[entry];
        return [
          entry,
          {
            entry,
            description: findingsGuide[entry],
            input: z.toJSONSchema(command.input),
            effect: command.catalogEffect,
          },
        ];
      }),
    ),
    fields: Object.fromEntries(
      Object.entries(data.fields).map(([id, field]) => {
        if (!("schema" in field)) return [id, field];
        const schema = schemas[field.schema];
        if (!schema) throw Error(`Route ${data.key}: missing field schema ${field.schema}`);
        return [id, { ...field, schema: z.toJSONSchema(schema, { io: "input" }) }];
      }),
    ),
    verbs: Object.fromEntries(
      Object.entries(data.verbs).map(([id, verb]) => {
        const entry = catalog.get(`command:${verb.entry}`) ?? catalog.get(verb.entry);
        const native = nativeDispatchDeclaration(verb.entry);
        const admitted = [...admittedRouteEntries.values()]
          .filter((row) => row.available())
          .map((row) => row.entries[verb.entry])
          .find(Boolean);
        const input = admitted
          ? z.toJSONSchema(admitted.input)
          : (entry?.discovery?.input ??
            (native?.requestSchemaJson ? JSON.parse(native.requestSchemaJson) : undefined));
        if (!input) throw Error(`Route ${data.key}: missing catalog input for ${verb.entry}`);
        return [id, { ...verb, input }];
      }),
    ),
  };
}
const routeDeclarationRead = (module: Pick<HostRouteModule, "data" | "schemas">) =>
  read(`route:${module.data.key}`, {
    input: z.strictObject({}),
    output: z.unknown(),
    run: () => projectRouteRead(module),
  });

export { graphRouteIds } from "../command-registry.ts";
function bind<I, O>(
  definition: Read<I, O>,
  args: I,
  publication: {
    subscription: string;
    generation: number;
    release?: boolean;
    readSet?: string;
  } | null = null,
) {
  return {
    name: definition.name,
    key: fingerprint([definition.name, definition.input.parse(args)]),
    args,
    publication,
    readSet: publication?.readSet,
    evaluate: async (port: InputPort) => (await evaluate(definition, args, port)).data,
    publish: (
      owner: Publications,
      id: string,
      generation: number,
      port: InputPort,
      keep?: (publication: Publication<unknown>) => Promise<() => void>,
      admitted?: ReturnType<Publications["admission"]>,
    ) => owner.publish(id, generation, definition, args, port, keep, admitted),
  };
}
// The Timeline is the kernel's read, not a route's: it is registered beside the route modules.
export const registeredReads: HostReadRegistry = readRegistry([
  ...productReads,
  ...Object.values(routeRegistry).map((route) => route.host),
  { reads: { [WORK_TIMELINE_READ]: workTimelineRead, [SHELL_TIMELINE_READ]: shellTimelineRead } },
]);
registeredReads.register(
  Object.fromEntries(
    Object.values(routeRegistry).map(({ key, host }) => [
      `route:${key}`,
      routeDeclarationRead(host),
    ]),
  ),
);
/** HTTP adapters select a read; composition and freshness belong to the evaluator. */
/** `by` is the request's author: the one per-caller read (`work.timeline`) is stamped with it here. */
export function graphRoute(
  id: string,
  raw: unknown,
  registry: HostReadRegistry = registeredReads,
  by: WorkAuthor | null = null,
  document?: DocumentRef,
) {
  if (!graphRouteIds.includes(id)) throw Error(`Unknown read door: ${id}`);
  const request = valueReadRequest.parse(raw),
    definition = registry.reads.get(request.read);
  if (!definition) throw Error(`Host read is not registered: ${request.read}`);
  const args = withTimelineCaller(request.read, request.args, by);
  if (!document) return bind(definition, definition.input.parse(args), request);
  const fields = z.record(z.string(), z.unknown()).parse(args);
  const withExecutionTarget = definition.input.safeParse({
    ...fields,
    target: { kind: "document", ref: document },
  });
  return bind(
    definition,
    withExecutionTarget.success
      ? withExecutionTarget.data
      : definition.input.parse({ ...fields, target: document }),
    request,
  );
}
