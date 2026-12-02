import { findCredential, reveal } from "@pe/host-contracts/credential-read";
import { onTestFinished } from "vite-plus/test";
import {
  bindControl,
  mintContext as registeredMintContext,
  retireContext,
} from "../../src/control.ts";
function retireContextFromHeader(header: string) {
  const token = findCredential(header);
  if (token) retireContext(token);
}
const mintContext = (...args: Parameters<typeof registeredMintContext>) =>
  reveal(registeredMintContext(...args));
import { testRegistry } from "../effect-test.ts";

/** Real run registry and host-minted credentials for HTTP/MCP journeys across turns. */
type Turn = { thread: string; turn: string };
// Named through `testRegistry`: inferred, the host's registry type is reachable only by a path a
// route directory's `@pe/host` import exposes, which declaration emit refuses as unportable.
export function peaTurns(): {
  runs: ReturnType<typeof testRegistry>;
  newTurn: (thread: string, root?: Turn) => { run: Turn; token: ReturnType<typeof mintContext> };
} {
  const tokens: string[] = [];
  const runs = testRegistry();
  bindControl({ runs });
  onTestFinished(() => {
    runs.closeAll();
    for (const token of tokens) retireContextFromHeader(token);
  });
  const active = new Map<string, { thread: string; turn: string }>();
  const newTurn = (thread: string, root?: { thread: string; turn: string }) => {
    const old = active.get(thread);
    if (old) runs.close(old, "completed");
    const run = { thread, turn: crypto.randomUUID() };
    runs.register(run, root ? [root] : []);
    active.set(thread, run);
    const token = mintContext({ kind: "pea", thread, run, root: root ?? run });
    tokens.push(token);
    return { run, token };
  };
  return { runs, newTurn };
}
