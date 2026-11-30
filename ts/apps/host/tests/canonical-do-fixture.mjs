import { servePeRoute } from "@pe/mcps/product-catalog";
import { memoryLanding } from "@pe/runtime";
import { createPeRoutes } from "../src/pe-routes.ts";

/**
 * @param {string} hostBaseUrl
 * @param {import("../src/capability-act.ts").CapabilityActPorts["script"]} [script]
 * @returns {(request: Request) => Promise<Response>}
 */
export function canonicalDo(hostBaseUrl, script) {
  const routes = createPeRoutes({
    registrations: [],
    store: {
      ...memoryLanding(),
      getState: async () => null,
      moveState: async () => false,
      setState: async () => {},
    },
    capabilityAct: {
      hostBaseUrl,
      script: script ?? (async () => undefined),
      pages: async () => [],
      postRevit: async () => {
        throw Error("Unexpected ribbon command in Do fixture");
      },
    },
  });
  return (request) => servePeRoute(request, (req) => routes.fetch(req));
}
