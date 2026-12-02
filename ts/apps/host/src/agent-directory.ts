import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { productPathNames } from "@pe/host-contracts/contracts";

import { hostOwnership, hostState } from "./host-ownership.ts";
/** Refuse checkout inheritance before composing a host that can start an agent session. */
export function prepareAgentDirectory(): void {
  const agent = hostState().agent;
  // The dev default lives under .artifacts in the checkout by design; fence only dev overrides.
  if (hostOwnership.lane === "dev" && process.env[productPathNames.productHomeVariable]?.trim()) {
    // Resolve the nearest existing ancestor too, so a junction cannot hide a checkout.
    let existing: string = agent;
    while (!existsSync(existing)) existing = dirname(existing);
    for (let ancestor = realpathSync(existing); ; ancestor = dirname(ancestor)) {
      if (existsSync(join(ancestor, ".git")))
        throw Error(
          `Agent directory ${agent} has a git checkout ancestor at ${ancestor}. ` +
            "The agent would inherit checkout instructions and MCP configuration. " +
            "Set PE_TOOLS_PRODUCT_HOME to a directory outside every git checkout.",
        );
      if (dirname(ancestor) === ancestor) break;
    }
  }
  try {
    mkdirSync(agent, { recursive: true });
  } catch (error) {
    console.error("Agent directory unavailable", { path: agent, error });
  }
}
