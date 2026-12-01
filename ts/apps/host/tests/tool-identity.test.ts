import { expect, test } from "vite-plus/test";
import { toolIdentity, toolLabel } from "../src/engine/view.ts";

// Names as the 0.7.36 field engine store recorded them (Codex) and as the engine's Claude adapter
// names MCP tools. The server stays part of the identity; only the label drops it.
test("a call keeps its server beside its name, and its label is plain words", () => {
  expect(toolIdentity("pea.pe_do")).toEqual({ server: "pea", name: "pe_do" });
  expect(toolIdentity("mcp__pea__pe_do")).toEqual({ server: "pea", name: "pe_do" });
  expect(toolIdentity("t3-code.t3_thread_read")).toEqual({
    server: "t3-code",
    name: "t3_thread_read",
  });
  expect(toolIdentity("acme-tools.diagram")).toEqual({ server: "acme-tools", name: "diagram" });
  expect(toolIdentity("command_execution")).toEqual({ name: "command_execution" });
  expect(toolLabel("t3_thread_read")).toBe("Read a chat");
  expect(toolLabel("sync_sheet_index")).toBe("Sync sheet index");
  // The label table has no prototype: an inherited name reads as its own words.
  expect(toolLabel("constructor")).toBe("Constructor");
  expect(toolLabel("toString")).toBe("Tostring");
});
