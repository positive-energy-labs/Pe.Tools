// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { HomesSettings } from "./host";

const call = vi.hoisted(() => vi.fn());
vi.mock("#/host/pe-client", () => ({ peClient: { call } }));
afterEach(cleanup);

test("Homes retries an unavailable load and sends only the field edited after it recovers", async () => {
  const status = { config: { firm: "C:/fixture/firm", user: "C:/fixture/user" }, homes: [] };
  call
    .mockRejectedValueOnce(Error("File is held"))
    .mockResolvedValueOnce(status)
    .mockResolvedValueOnce(status);
  render(<HomesSettings refusal={null} />);
  const save = screen.getByRole("button", { name: "save homes" });
  fireEvent.click(save);
  await screen.findByText("Could not load the content folders. Trying again.");
  expect(call.mock.calls).toEqual([["homes.get", {}]]);
  await waitFor(() => expect(screen.getByDisplayValue(status.config.user)).toBeTruthy(), {
    timeout: 3000,
  });
  fireEvent.change(screen.getByDisplayValue(status.config.firm), { target: { value: "" } });
  fireEvent.click(save);
  await waitFor(() => expect(call).toHaveBeenLastCalledWith("homes.put", { body: { firm: null } }));
});
