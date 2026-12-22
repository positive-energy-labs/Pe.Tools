import { credentialRegistry, diagnosticSecrets, reveal } from "@pe/host-contracts/credential-read";
import { expect, test } from "vite-plus/test";
import { contextCallerOf, mintContext, retireContext } from "../src/page-identity.ts";

test("terminal contexts retire independently and release their registered values", () => {
  const terminal = mintContext({ kind: "human", via: "cli" });
  const terminalRaw = reveal(terminal);
  const otherTerminal = mintContext({ kind: "human", via: "local" });
  try {
    expect(contextCallerOf(terminalRaw)).toEqual({ kind: "human", via: "cli" });
    expect(contextCallerOf(reveal(otherTerminal))).toEqual({ kind: "human", via: "local" });
    retireContext(terminal);
    expect(credentialRegistry.find(terminalRaw)).toBeUndefined();
    expect(contextCallerOf(reveal(otherTerminal))).toEqual({ kind: "human", via: "local" });
    expect(diagnosticSecrets.current().has(terminalRaw)).toBe(false);
  } finally {
    retireContext(terminal);
    retireContext(otherTerminal);
  }
});
