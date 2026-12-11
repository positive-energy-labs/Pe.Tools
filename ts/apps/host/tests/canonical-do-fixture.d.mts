import type { ScriptMode } from "@pe/host-contracts/agent";

// MCP's declaration check stops at the fixture's HTTP seam, outside the Host source graph.
export function canonicalDo(
  hostBaseUrl: string,
  script?: (key: string) => Promise<{ mode: ScriptMode; sourceBundle: unknown } | undefined>,
): (request: Request) => Promise<Response>;
