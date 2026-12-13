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

/** Portable `@pe/host-core` product read definitions ready for `hostCoreLayer({ reads })`. */
export const coreProductReads: ReadonlyArray<RegisteredRead<any, any>> = [
  ...Object.values(ductsCoreReads),
  ...Object.values(ductSystemsCoreReads),
  ...Object.values(fansCoreReads),
  ...Object.values(roomsCoreReads),
];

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
