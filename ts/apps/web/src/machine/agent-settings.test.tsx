// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { agentSettingsSpecSchema } from "@pe/agent-contracts/agent-settings";
import { Schema } from "effect";
import generated from "../../../host/src/engine/agent-settings.generated.json";
import { AgentSettingsForm } from "./settings-fields";
import { ProviderSettings } from "./provider-settings";

afterEach(cleanup);

test("renders the checked-in settings projection and submits a checkbox edit from it", async () => {
  const spec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
  const apply = vi.fn(async () => {});
  const view = render(
    <AgentSettingsForm snapshot={{ spec, values: {}, instances: [] }} apply={apply} />,
  );
  const checkbox = view.getByRole("checkbox", { name: /^continue threads after server update$/i });
  expect((checkbox as HTMLInputElement).checked).toBe(true);
  expect(view.getByRole("button", { name: /^response streaming mode$/i }).textContent).toContain(
    "Paragraph",
  );
  expect(view.getByRole("textbox", { name: /^thread title instructions$/i })).toBeTruthy();
  const days = view.getByRole("spinbutton", { name: "Sidebar Auto Settle After Days" });
  expect(days.getAttribute("min")).toBe("1");
  expect(days.getAttribute("max")).toBe("90");
  expect(days).toHaveProperty("value", "7");
  expect(view.getByRole("checkbox", { name: "Sidebar Auto Settle On Merge" })).toHaveProperty(
    "checked",
    true,
  );
  expect(view.queryByText("Binary path")).toBeNull();
  fireEvent.click(checkbox);
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "field",
      path: ["continueThreadsAfterServerUpdate"],
      value: false,
    }),
  );
  fireEvent.change(days, { target: { value: "" } });
  fireEvent.click(view.getByRole("button", { name: "Save Sidebar Auto Settle After Days" }));
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "field",
      path: ["sidebarAutoSettleAfterDays"],
      value: null,
    }),
  );
});

test("shows annotated choices and a write-only password for a provider instance", async () => {
  const spec = Schema.decodeUnknownSync(agentSettingsSpecSchema)(generated);
  const view = render(
    <ProviderSettings
      snapshot={{
        spec,
        values: {},
        instances: [],
        providers: [
          {
            id: "office",
            driver: "antigravity",
            label: "Antigravity",
            displayName: "Office",
            status: "Sign-in required",
            enabled: true,
            canInstall: true,
            canUpdate: false,
            canSignIn: true,
            canSignOut: false,
            environment: [{ name: "API_TOKEN", secret: true }],
            values: {
              authMethod: "gemini-api-key",
              apiKey: true,
            },
          },
        ],
      }}
      apply={async () => {}}
      disabled={false}
    />,
  );
  expect(view.getByRole("button", { name: "Office" }).getAttribute("aria-pressed")).toBe("true");
  expect(view.getByRole("button", { name: "Sign-in method" }).textContent).toContain(
    "Gemini API key",
  );
  const secret = view.getByLabelText("API key");
  if (!(secret instanceof HTMLInputElement)) throw new Error("Expected a password input");
  expect(secret.type).toBe("password");
  expect(secret.value).toBe("");
  expect(secret.placeholder).toBe("Configured");
  expect(view.getByLabelText("Value for API_TOKEN")).toHaveProperty("value", "");
  expect(view.queryByText("GCP project")).toBeNull();
  expect(view.queryByText("Custom Models")).toBeNull();
});
