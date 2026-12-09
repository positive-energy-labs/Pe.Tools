import { graphRouteIds, readRegistry, type HostReadRegistry } from "../command-registry.ts";
import { productReads } from "../product-executors.generated.ts";
import * as chatHost from "../../../web/src/chat/host.ts";
import * as familiesHost from "../../../web/src/families/host.ts";
import * as controlsHost from "../../../web/src/machine/routes/controls/host.ts";
import * as opsHost from "../../../web/src/ops/host.ts";
import * as pageHost from "../../../web/src/page/host.ts";
import * as podsHost from "../../../web/src/pods/host.ts";
import * as settingsHost from "../../../web/src/settings/host.ts";
import {
  SHELL_TIMELINE_READ,
  WORK_TIMELINE_READ,
  valueReadRequest,
  type DocumentKey,
  type WorkAuthor,
} from "@pe/agent-contracts";
import {
  evaluate,
  fingerprint,
  type InputPort,
  type Read,
} from "@pe/host-internal/reads/evaluator";
import { z } from "zod";
import { shellTimelineRead } from "./shell-timeline.ts";
import type { Publication, Publications } from "./publications.ts";
import { withTimelineCaller, workTimelineRead } from "./work-timeline.ts";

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

export const registeredReads: HostReadRegistry = readRegistry([
  ...productReads,
  chatHost,
  familiesHost,
  controlsHost,
  opsHost,
  pageHost,
  podsHost,
  settingsHost,
  { reads: { [WORK_TIMELINE_READ]: workTimelineRead, [SHELL_TIMELINE_READ]: shellTimelineRead } },
]);

/** HTTP adapters select a read; composition and freshness belong to the evaluator. */
export function graphRoute(
  id: string,
  raw: unknown,
  registry: HostReadRegistry = registeredReads,
  by: WorkAuthor | null = null,
  document?: DocumentKey,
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
    target: { kind: "document", key: document },
  });
  return bind(
    definition,
    withExecutionTarget.success
      ? withExecutionTarget.data
      : definition.input.parse({ ...fields, target: document }),
    request,
  );
}
