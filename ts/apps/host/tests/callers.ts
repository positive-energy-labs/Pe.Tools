import { randomUUID } from "node:crypto";
import { HOST_RUNTIME_SERVICE_HEADER } from "@pe/host-contracts/contracts";
import type { Caller } from "@pe/host-contracts/agent";
import type { RequestIdentityValue } from "@pe/host-core";
import { resolveDesktopHostConfig } from "../src/desktop-config.ts";

export const human: Caller = { kind: "human", via: "local" };

export const asCaller =
  <W, R>(
    caller: Caller,
    handler: (request: Request, wait?: W, identity?: RequestIdentityValue) => R,
  ) =>
  (request: Request, wait?: W): R =>
    handler(request, wait, {
      requestId: randomUUID(),
      caller,
      readOnly: false,
    });

export const serviceHeaders = () => ({
  [HOST_RUNTIME_SERVICE_HEADER]: resolveDesktopHostConfig().serviceName,
});
