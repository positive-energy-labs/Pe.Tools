import { expect, test } from "vite-plus/test";
import { SessionRef, type AgentModels } from "@pe/agent-contracts/pea-session";
import { commandRows, parseCommand } from "./composer-commands";
import { choicesOf, enginesOf, laneWords, modelWord, traitRungs } from "./composer-provider";
import { contextReading, subagentWord } from "./composer-gauges";

type Row = AgentModels["models"][number];
const row = (instanceId: string, provider: string, model: string, enabled = true): Row => ({
  instanceId,
  provider,
  model,
  label: model,
  enabled,
});

test("one / list: composer commands first, then the engine's; a composer word shadows an engine command", () => {
  const rows = commandRows({ subagents: "No subagents in this thread" }, [
    { kind: "command", name: "context", description: "engine context" },
    { kind: "command", name: "compact" },
    { kind: "skill", name: "fixture-review", description: "Review" },
  ]);
  expect(rows.map(({ name }) => name)).toEqual([
    "attach",
    "document",
    "open",
    "engine",
    "model",
    "reasoning",
    "fast",
    "context",
    "subagents",
    "captures",
    "stop",
    "compact",
    "fixture-review",
  ]);
  expect(rows.find(({ name }) => name === "context")?.kind).toBe("composer");
  expect(rows.find(({ name }) => name === "subagents")?.refusal).toBe(
    "No subagents in this thread",
  );
  expect(rows.at(-1)?.kind).toBe("skill");
});

test("a typed composer command carries its query; anything else is text for Pea", () => {
  expect(parseCommand("/model sonnet")).toEqual({ name: "model", query: "sonnet" });
  expect(parseCommand("  /context ")).toEqual({ name: "context", query: undefined });
  expect(parseCommand("/fixture-review now")).toBeUndefined();
  expect(parseCommand("model")).toBeUndefined();
});

test("engines group by the catalog's provider, one row per model, the chosen instance kept", () => {
  const engines = enginesOf(
    [
      row("claude-a", "Claude", "sonnet", false),
      row("codex", "Codex", "gpt-5.5"),
      row("claude-b", "Claude", "sonnet"),
      row("claude-b", "Claude", "opus"),
    ],
    { instanceId: "claude-a" },
  );
  expect(engines.map(({ name }) => name)).toEqual(["Claude", "Codex"]);
  expect(engines[0]!.rows.map(({ instanceId, model }) => `${instanceId}/${model}`)).toEqual([
    "claude-a/sonnet",
    "claude-b/opus",
  ]);
  // Nothing chosen on that instance: the enabled one wins.
  expect(
    enginesOf([row("a", "Claude", "sonnet", false), row("b", "Claude", "sonnet")])[0]!.rows[0]!
      .instanceId,
  ).toBe("b");
});

test("the provider label drops the engine word the mark already says, and never cuts a word", () => {
  expect(modelWord("Claude Sonnet 5.5", "Claude")).toBe("Sonnet 5.5");
  expect(modelWord("GPT-5.5", "Codex")).toBe("GPT-5.5");
  expect(modelWord("Claude", "Claude")).toBe("Claude");
  expect(modelWord("Claudette 2", "Claude")).toBe("Claudette 2");
  expect(modelWord("Claude Haiku 5.5", "Pea Claude", "claude")).toBe("Haiku 5.5");
});

test("trait rungs: reasoning, then fast, then the rest; fast pairs read fast and not fast", () => {
  const tier = {
    kind: "select" as const,
    id: "tier",
    label: "Service Tier",
    choices: [
      { id: "default", label: "Standard" },
      { id: "fast", label: "Fast" },
    ],
  };
  const effort = {
    kind: "select" as const,
    id: "effort",
    label: "Effort",
    choices: [{ id: "high", label: "High" }],
  };
  const thinking = { kind: "boolean" as const, id: "thinking", label: "Thinking" };
  const rungs = traitRungs([tier, thinking, effort]);
  expect(rungs.map(({ label, trait }) => `${label}:${trait?.id}`)).toEqual([
    "Reasoning:effort",
    "Fast:tier",
    "Thinking:thinking",
  ]);
  expect(choicesOf(tier).map(({ label }) => label)).toEqual(["not fast", "fast"]);
  expect(traitRungs([]).map(({ trait }) => trait)).toEqual([undefined, undefined]);
});

test("the lane reads credential and route from the engine's inference, read-only", () => {
  expect(
    laneWords(
      { credential: "firm-key", gateway: "https://gw.firm.example/v1", pending: false },
      "claude",
    ),
  ).toEqual({ short: "firm key, gateway", long: "firm key, via gw.firm.example" });
  expect(laneWords({ credential: "subscription", gateway: "", pending: true }, "codex")).toEqual({
    short: "ChatGPT subscription, direct",
    long: "ChatGPT subscription, direct; a change applies when runs finish",
  });
});

test("context and subagents say what was measured, never a guessed share", () => {
  expect(contextReading(undefined)).toEqual({ hint: "Context use unavailable", word: "context —" });
  expect(contextReading({ used: 9400 }).share).toBeUndefined();
  expect(contextReading({ used: 80000, window: 100000 })).toMatchObject({
    share: 0.8,
    word: "context 80%",
  });
  expect(
    subagentWord([
      { ref: SessionRef.make("a"), title: "A", phase: "running", kind: "subagent" },
      { ref: SessionRef.make("b"), title: "B", phase: "completed", kind: "delegated" },
    ]),
  ).toBe("1/2 subagents");
});
