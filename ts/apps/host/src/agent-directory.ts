import { stateSegments } from "@pe/host-contracts/service-identity";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { productPathNames } from "@pe/host-contracts/contracts";
import { note, stateKind } from "@pe/host-contracts/kinds";
import { z } from "zod";

import { hostOwnership, hostState } from "./host-ownership.ts";
const instructionsKind = stateKind({
  schema: z.string(),
  parse: (text) => text,
  place: () => "Agent instructions",
  segments: () => [...stateSegments("agent"), productPathNames.agentInstructionsFileName],
});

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
  const file = instructionsKind.in(hostState());
  const instructions = file.path;
  try {
    mkdirSync(agent, { recursive: true });
    // Pea's posture rides each provider's system prompt (agent LEDGER 2026-11-28, posture), and
    // AGENTS.md here becomes the person's own. Remove only a copy an earlier host wrote: every
    // kernel it wrote opens with this sentence, and ADR 0037 rule 6 kept no hand edits to it.
    if (
      existsSync(instructions) &&
      readFileSync(instructions, "utf8").startsWith("You are Positive Energy Agent, Pea")
    )
      rmSync(instructions);
  } catch (error) {
    console.error("Agent directory unavailable", { path: instructions, error });
    note(hostState(), {
      class: "keep",
      place: "Agent instructions",
      path: instructions,
      sha256: null,
      reason: `Instructions unavailable: ${String(error)}`,
    });
  }
}
