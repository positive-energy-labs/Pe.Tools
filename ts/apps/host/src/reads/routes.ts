import { ductSystemsCoreReads } from "@pe/duct-systems-host";
import { ductsCoreReads } from "@pe/ducts-host";
import { fansCoreReads } from "@pe/fans-host";
import { roomsCoreReads } from "@pe/rooms-host";
import type { RegisteredRead } from "@pe/host-core/reads";
import { graphRouteIds, readRegistry, type HostReadRegistry } from "../command-registry.ts";
import { productReads } from "../product-executors.generated.ts";
import * as familiesHost from "../../../web/src/families/host.ts";
import * as controlsHost from "../../../web/src/machine/routes/controls/host.ts";
import * as opsHost from "../../../web/src/ops/host.ts";
import * as pageHost from "../../../web/src/page/host.ts";
import * as podsHost from "../../../web/src/pods/host.ts";
import * as settingsHost from "../../../web/src/settings/host.ts";
import {
  SHELL_TIMELINE_READ,
  WORK_TIMELINE_READ,
  canonicalRouteInput,
  statelessReadRequest,
  type DocumentKey,
  type WorkAuthor,
} from "@pe/host-contracts/agent";
import { sha256Hex } from "@pe/host-core";
import { hostResource } from "@pe/host-internal/builtin-read-handles";
import { InvalidRead } from "@pe/host-internal/read-errors";
import type { Read } from "@pe/host-internal/read-graph";
import { z } from "zod";
import { shellTimelineRead } from "./shell-timeline.ts";
import { withTimelineCaller, workTimelineRead } from "./work-timeline.ts";

export { graphRouteIds } from "../command-registry.ts";

/** Portable `@pe/host-core` product read definitions ready for `hostCoreLayer({ reads })`. */
export const coreProductReads: ReadonlyArray<RegisteredRead<any, any>> = [
  ...Object.values(ductsCoreReads),
  ...Object.values(ductSystemsCoreReads),
  ...Object.values(fansCoreReads),
  ...Object.values(roomsCoreReads),
];

/** One read bound to its normalized args; `key` names `(read, args)` wherever it is held. */
function bind<I>(definition: Read<I, unknown>, args: I) {
  return {
    name: definition.name,
    key: sha256Hex(canonicalRouteInput([[definition.name, definition.input.parse(args)]])),
    args,
    definition,
  };
}

export const registeredReads: HostReadRegistry = readRegistry([
  ...productReads,
  familiesHost,
  controlsHost,
  opsHost,
  pageHost,
  podsHost,
  settingsHost,
  {
    reads: {
      "host.resource": hostResource,
      [WORK_TIMELINE_READ]: workTimelineRead,
      [SHELL_TIMELINE_READ]: shellTimelineRead,
    },
  },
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
  const request = decode(statelessReadRequest, raw),
    definition = registry.reads.get(request.read);
  if (!definition) throw invalid(`Host read is not registered: ${request.read}`);
  const args = withTimelineCaller(request.read, request.args, by);
  if (!document) return bind(definition, decode(definition.input, args));
  const fields = decode(z.record(z.string(), z.unknown()), args);
  const withExecutionTarget = definition.input.safeParse({
    ...fields,
    target: { kind: "document", key: document },
  });
  return bind(
    definition,
    withExecutionTarget.success
      ? withExecutionTarget.data
      : decode(definition.input, { ...fields, target: document }),
  );
}

/** A request the read door cannot decode is the caller's to fix (400), never a host failure. */
const invalid = (message: string) =>
  new InvalidRead({ message, status: 400, problem: "read.input" });
function decode<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid(z.prettifyError(parsed.error));
  return parsed.data;
}
