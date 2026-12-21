import { randomUUID } from "node:crypto";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import type { Caller } from "@pe/host-contracts/agent";
import type { RequestIdentityValue } from "@pe/host-core";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";

export const human: Caller = { kind: "human", via: "local" };

export const asCaller =
  <W, V, R>(
    caller: Caller,
    handler: (request: Request, wait?: W, view?: V, identity?: RequestIdentityValue) => R,
  ) =>
  (request: Request, wait?: W, view?: V): R =>
    handler(request, wait, view, {
      requestId: randomUUID(),
      caller,
      readOnly: false,
    });

export const serviceHeaders = () => ({
  [HOST_RUNTIME_SERVICE_HEADER]: resolveDesktopHostConfig().serviceName,
});
