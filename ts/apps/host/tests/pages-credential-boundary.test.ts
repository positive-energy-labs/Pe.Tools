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

test("an earlier consumer slot holding the same bytes never shadows a host-minted caller context", () => {
  const earlier = credentialRegistry.read("caller:terminal", () => "initial-terminal-seed");
  const minted = mintContext({ kind: "human", via: "cli" });
  const raw = reveal(minted);
  const adopted = credentialRegistry.read("caller:terminal", () => raw);
  try {
    expect(adopted).not.toBe(earlier);
    expect(contextCallerOf(raw)).toEqual({ kind: "human", via: "cli" });
    retireContext(minted);
    expect(contextCallerOf(raw)).toBeUndefined();
  } finally {
    retireContext(minted);
    credentialRegistry.release("caller:terminal", adopted);
  }
});
