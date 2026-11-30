// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { DeviceSettings } from "./devices";

vi.mock("#/host/pe-client", () => ({
  peClient: {
    call: async () => ({
      sessions: [
        {
          id: "fixture",
          label: "Fixture MCP",
          audience: "mcp",
          transports: ["ssh"],
          expiresAt: "2099-01-01T00:00:00Z",
        },
      ],
    }),
  },
}));

afterEach(cleanup);

test("paired MCP devices show read-only access without a thread picker", async () => {
  render(<DeviceSettings refusal={null} remoteUrl={null} />);
  expect(await screen.findByText("Fixture MCP")).toBeTruthy();
  expect(screen.getByText("Read only")).toBeTruthy();
  expect(screen.queryByText("Bind a thread")).toBeNull();
});
