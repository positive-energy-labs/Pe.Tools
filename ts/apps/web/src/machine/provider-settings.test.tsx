// @vitest-environment jsdom
// Settings → Pea as a view of the lanes reading plus its acts: the picker's list laid open, with
// what only Settings has in each section's slot.
import { projectGatewayOrigin } from "@pe/agent-contracts/gateway";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { LaneNeed, laneNeedAct, type Lane } from "@pe/agent-contracts/pea-session";
import { engineName, laneNeed, laneTitle } from "#/host/agent-lanes";
import { ProviderSettings, actWords } from "./provider-settings";
import {
  SAMPLE_MACHINES,
  checking,
  needs,
  off,
  ready,
  sampleLane,
  sampleSnapshot,
  type SampleMachine,
} from "./lane-samples";

beforeEach(() =>
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  ),
);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = (
  lanes: readonly Lane[],
  extra: Partial<Parameters<typeof ProviderSettings>[0]> = {},
) => {
  const apply = vi.fn(async () => {});
  const choose = vi.fn(async () => {});
  const view = render(
    <ProviderSettings
      snapshot={sampleSnapshot(lanes)}
      lanes={lanes}
      disabled={false}
      apply={apply}
      choose={choose}
      {...extra}
    />,
  );
  return { view, apply, choose };
};
const sample = (machine: SampleMachine) =>
  show(machine.lanes, {
    snapshot: machine.snapshot,
    ...(machine.default ? { defaultChoice: machine.default } : {}),
  });
const heads = () => [...document.querySelectorAll(".dl-row-head")].map((head) => head.textContent);
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

test("a missing chosen executable can be replaced from Settings", async () => {
  const lane = sampleLane("codex", "sub", needs("not-installed"));
  const snapshot = sampleSnapshot([lane]);
  const { apply } = show([lane], {
    snapshot: {
      ...snapshot,
      providers: snapshot.providers?.map((row) => ({ ...row, binaryPath: "C:/old/codex.exe" })),
    },
  });
  press("Executable path for Codex");
  const input = screen.getByLabelText("Executable path for Codex");
  expect((input as HTMLInputElement).value).toBe("C:/old/codex.exe");
  fireEvent.change(input, { target: { value: "C:/new/codex.exe" } });
  press("Save executable path");
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "field",
      instanceId: lane.id,
      path: ["binaryPath"],
      value: "C:/new/codex.exe",
    }),
  );
});

test("sections are the payers present, ready first; a missing engine is one Install", async () => {
  const { apply } = sample(SAMPLE_MACHINES.coworker);
  expect(heads()).toEqual([
    "Claude · Firm key",
    "Claude · Your subscription",
    "Claude · Your key",
    "Claude · Your subscription through https://aperture.firm.example",
    "Claude · Gateway key through https://aperture.firm.example",
    "Codex",
  ]);
  expect(screen.getByText("Codex is not installed.")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /^Install/ })).toHaveLength(1);
  press("Install: Codex");
  await waitFor(() =>
    expect(apply).toHaveBeenCalledExactlyOnceWith({ kind: "install", instanceId: "codex-sub" }),
  );
});

test("every cause shows its act's button, or only its sentence when the firm must fix it", () => {
  for (const why of LaneNeed.literals)
    for (const [way, pays] of [
      ["sub", "subscription"],
      ["key", "personal-key"],
      ["firm", "firm-key"],
      ["gw-key", "gateway-key"],
    ] as const) {
      if (why === "not-installed") continue;
      const lane = sampleLane("claude", way, needs(why));
      show([lane]);
      const need = laneNeed(lane)!;
      expect(screen.getByText(need.detail)).toBeTruthy();
      const act = laneNeedAct(why, pays);
      const name = `${actWords[act]}: ${act === "install" ? engineName(lane) : laneTitle(lane)}`;
      if (need.firm) expect(screen.queryByRole("button", { name })).toBeNull();
      else expect(screen.getByRole("button", { name }).textContent).toBe(actWords[act]);
      cleanup();
    }
});

test("checking reads as itself; an off section stays in the list and switches back on", async () => {
  const lanes = [sampleLane("claude", "sub", checking), sampleLane("codex", "key", off)];
  const { apply } = show(lanes);
  expect(screen.getByText("Pea is still checking Claude. Try again in a moment.")).toBeTruthy();
  expect(heads()).toEqual(["Claude · Your subscription", "Codex · Your key"]);
  press("Switch on: Codex · Your key");
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "enable-provider",
      instanceId: "codex-key",
      enabled: true,
    }),
  );
});

test("pressing a model sets where new chats start; the marker and the line say which", async () => {
  const { choose } = sample(SAMPLE_MACHINES.owner);
  expect(screen.getByText("Codex · Your subscription · GPT-5.5 Codex")).toBeTruthy();
  const marked = screen
    .getAllByRole("option")
    .filter((row) => row.textContent?.includes("new chats"))
    .map((row) => row.getAttribute("data-key"));
  expect(marked).toEqual(["model:codex-sub:gpt-5.5-codex"]);
  fireEvent.click(screen.getAllByRole("option", { name: /^Sonnet 5.5/ })[0]!);
  await waitFor(() =>
    expect(choose).toHaveBeenCalledExactlyOnceWith({
      lane: "claude-sub",
      model: "claude-sonnet-5-5",
    }),
  );
});

test("each section's controls send the Settings act they always were", async () => {
  const lanes = [
    sampleLane("claude", "sub", needs("not-signed-in")),
    sampleLane("claude", "key", needs("key-missing")),
    sampleLane("claude", "firm", needs("did-not-start")),
    sampleLane("claude", "gw-sub", needs("gateway-no-model")),
    sampleLane("codex", "sub", ready),
    sampleLane("codex", "key", ready),
  ];
  const snapshot = sampleSnapshot(lanes);
  const signedIn = snapshot.providers!.map((row) =>
    row.id === "codex-sub"
      ? { ...row, canSignOut: true }
      : row.id === "codex-key"
        ? { ...row, keyFingerprint: "1234567890abcdef" }
        : row,
  );
  const { apply } = show(lanes, { snapshot: { ...snapshot, providers: signedIn } });
  expect(screen.getByText("1234567890abcdef").textContent).toBe("1234567890abcdef");
  const sent = async (name: string, body: object) => {
    press(name);
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith(body));
  };
  await sent("Sign in: Claude · Your subscription", { kind: "sign-in", instanceId: "claude-sub" });
  await sent("Check again: Claude · Firm key", { kind: "check-again", instanceId: "claude-firm" });
  await sent("Sign out: Codex · Your subscription", { kind: "sign-out", instanceId: "codex-sub" });
  await sent("Switch off: Codex · Your key", {
    kind: "enable-provider",
    instanceId: "codex-key",
    enabled: false,
  });
  await sent("Remove key: Codex · Your key", {
    kind: "remove-environment",
    instanceId: "codex-key",
    name: "OPENAI_API_KEY",
  });
  press("Add key: Claude · Your key");
  fireEvent.change(screen.getByLabelText("API key for Claude · Your key"), {
    target: { value: "sk-ant-test" },
  });
  await sent("Save key: Claude · Your key", {
    kind: "set-environment",
    instanceId: "claude-key",
    name: "ANTHROPIC_API_KEY",
    value: "sk-ant-test",
    secret: true,
  });
  await waitFor(() => expect(screen.queryByLabelText("API key for Claude · Your key")).toBeNull());
  press("Replace key: Codex · Your key");
  expect(screen.getByLabelText("API key for Codex · Your key")).toBeTruthy();
  press("Fix gateway: Claude · Your subscription through https://aperture.firm.example");
  expect(
    screen.getByText("Agent defaults").closest("[aria-expanded]")?.getAttribute("aria-expanded"),
  ).toBe("true");
});

test("Fix gateway opens the gateway address and Save sends it", async () => {
  const lanes = [sampleLane("claude", "gw-sub", needs("gateway-no-model"))];
  const { apply } = show(lanes, {
    snapshot: sampleSnapshot(lanes, { firm: "https://aperture.firm.example" }),
  });
  press("Fix gateway: Claude · Your subscription through https://aperture.firm.example");
  fireEvent.change(screen.getByLabelText("Inference gateway"), {
    target: { value: "https://gw.mine.example" },
  });
  press("Save Inference gateway");
  await waitFor(() =>
    expect(apply).toHaveBeenCalledWith({
      kind: "field",
      path: ["inferenceGateway"],
      value: "https://gw.mine.example",
    }),
  );
});

test("an install in progress offers Cancel; an installed engine offers Update once", async () => {
  const lanes = [
    sampleLane("codex", "sub", needs("not-installed")),
    sampleLane("claude", "sub", ready),
    sampleLane("claude", "key", ready),
  ];
  const snapshot = sampleSnapshot(lanes);
  const providers = snapshot.providers!.map((row) =>
    row.mark === "codex"
      ? {
          ...row,
          installation: {
            phase: "downloading" as const,
            operationId: "op-1",
            downloadedBytes: 10,
            totalBytes: 100,
            version: null,
            installedVersion: null,
            canRemove: false,
            message: "Downloading Codex.",
          },
        }
      : { ...row, canUpdate: true },
  );
  const { apply } = show(lanes, { snapshot: { ...snapshot, providers } });
  expect(screen.getByRole("button", { name: "Install: Codex…" })).toBeTruthy();
  press("Cancel installation: Codex");
  await waitFor(() =>
    expect(apply).toHaveBeenLastCalledWith({
      kind: "cancel-install",
      instanceId: "codex-sub",
      operationId: "op-1",
    }),
  );
  expect(screen.getAllByRole("button", { name: "Update Claude" })).toHaveLength(1);
  press("Update Claude");
  await waitFor(() =>
    expect(apply).toHaveBeenLastCalledWith({ kind: "update-runtime", instanceId: "claude-sub" }),
  );
});

test("the foot names the gateway and who set it", () => {
  const lanes = [sampleLane("claude", "gw-sub", ready)];
  show(lanes, {
    snapshot: {
      ...sampleSnapshot(lanes),
      values: { inferenceGateway: projectGatewayOrigin("https://gw.example") },
    },
  });
  expect(screen.getByText("Gateway https://gw.example · set here")).toBeTruthy();
  cleanup();
  show(lanes);
  expect(screen.getByText("No gateway: engines answer directly.")).toBeTruthy();
});

test("a lane another surface sent the person to fix opens its key field", () => {
  const lanes = [sampleLane("claude", "key", needs("key-missing"))];
  show(lanes, { initialProviderId: "claude-key" });
  expect(screen.getByLabelText("API key for Claude · Your key")).toBeTruthy();
  press("Cancel");
  expect(screen.queryByLabelText("API key for Claude · Your key")).toBeNull();
});

test("the model new chats start on is never folded into N more", () => {
  const lane = sampleLane("claude", "sub", ready);
  const models = ["a", "b", "c", "d", "e", "f"].map((id) => ({ model: id, label: `Model ${id}` }));
  const wide: Lane = { ...lane, state: { is: "ready", models: [models[0]!, ...models.slice(1)] } };
  show([wide], { defaultChoice: { lane: wide.id, model: "f" } });
  expect(screen.getByRole("option", { name: /^Model f/ }).textContent).toContain("new chats");
  cleanup();
  show([wide]);
  expect(screen.queryByRole("option", { name: /^Model f/ })).toBeNull();
  expect(screen.getByText(/3 more/)).toBeTruthy();
});
