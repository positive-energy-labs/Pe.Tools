// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

test("the device thread field takes focus and accepts typing on click", async () => {
  const user = userEvent.setup();
  render(<DeviceSettings refusal={null} remoteUrl={null} allowRemoteAdministration={false} />);
  await user.click(await screen.findByText("Bind a thread"));
  const field = screen.getByRole("textbox", { name: "Thread for Fixture MCP" });
  expect(fireEvent.mouseDown(field)).toBe(true);
  await user.click(field);
  expect(document.activeElement).toBe(field);
  await user.keyboard("fixture-thread");
  expect((field as HTMLInputElement).value).toBe("fixture-thread");
});
