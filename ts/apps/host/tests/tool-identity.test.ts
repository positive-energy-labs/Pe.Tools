import { expect, test } from "vite-plus/test";
import { peaProductTools, peaToolLabels } from "@pe/mcps";
import { OTHER_SERVER, toolIdentity, toolLabel } from "../src/engine/view.ts";

// Names as the 0.7.36 field engine store recorded them (Codex, with `toolSource` for MCP tools) and
// as the engine's Claude adapter names MCP tools. The server stays part of the identity; the label
// is display only.
test("one parse gives server and tool, and a name that does not parse is another server", () => {
  const table: [string, { key: string } | null, ReturnType<typeof toolIdentity>][] = [
    ["pea.pe_do", { key: "mcp:pea" }, { server: "pea", name: "pe_do" }],
    ["pea.pe_do", null, { server: "pea", name: "pe_do" }],
    ["mcp__pea__pe_do", null, { server: "pea", name: "pe_do" }],
    ["mcp__pea__pe_page_append", null, { server: "pea", name: "pe_page_append" }],
    ["t3-code.t3_thread_read", null, { server: "t3-code", name: "t3_thread_read" }],
    ["mcp__t3-code__t3_thread_read", null, { server: "t3-code", name: "t3_thread_read" }],
    ["acme-tools.diagram", null, { server: "acme-tools", name: "diagram" }],
    ["command_execution", null, { server: null, name: "command_execution" }],
    ["WebFetch", null, { server: null, name: "WebFetch" }],
    // Not cleanly one server and one tool: never Pe's.
    ["pea.pe.do", null, { server: OTHER_SERVER, name: "pea.pe.do" }],
    ["evil.pea.pe_do", { key: "mcp:pea" }, { server: OTHER_SERVER, name: "evil.pea.pe_do" }],
    ["pea pe_do", null, { server: OTHER_SERVER, name: "pea pe_do" }],
  ];
  for (const [wire, source, identity] of table)
    expect(toolIdentity(wire, source), wire).toEqual(identity);
});

test("every registered Pe tool has a plain label, and nothing else reads as a raw name", () => {
  for (const [key, tool] of Object.entries(peaProductTools)) {
    expect(tool.id, "each key is its tool's id").toBe(key);
    expect(toolLabel({ server: "pea", name: key })).toBe(
      peaToolLabels[key as keyof typeof peaToolLabels],
    );
  }
  // The reviewer's probes (2026-12-01).
  expect(toolLabel(toolIdentity("pea.pe_page_append"))).toBe("Add to a page");
  expect(toolLabel(toolIdentity("TaskCreate"))).toBe("Update the task list");
  expect(toolLabel(toolIdentity("WebFetch"))).toBe("Read a web page");
  const long = toolLabel(toolIdentity(`acme.${"x".repeat(16_384)}`));
  expect(long).toBe("Used a tool");
  expect(toolLabel(toolIdentity("t3-code.t3_thread_read"))).toBe("Read a chat");
  expect(toolLabel(toolIdentity("acme-tools.sync_sheet_index"))).toBe("Used a tool");
  expect(toolLabel(toolIdentity("github.create_issue"))).toBe("Used a tool from GitHub");
  // Another server's Pe-named tool is not Pe's.
  expect(toolLabel(toolIdentity("acme.pe_do"))).toBe("Used a tool");
  // The tables have no prototype.
  expect(toolLabel({ server: "pea", name: "constructor" })).toBe("Used a tool");
  expect(toolLabel({ server: null, name: "toString" })).toBe("Used a tool");
});
