import { browserHasWindow } from "@pe/web-kernel/shell/browser-address";
import { browserAddress } from "#/route/address-transport";
export interface WorkbenchEndpointConfig {
  origin: string;
}

/**
 * Resolves the workbench server origin. Post-squash there is exactly one origin — the
 * host that serves this SPA. No dev-port /
 * token query params, no injected globals: the browser talks to one origin for everything.
 */
export function resolveWorkbenchConfig(): WorkbenchEndpointConfig {
  if (!browserHasWindow()) return { origin: "" };
  return { origin: browserAddress().origin };
}
