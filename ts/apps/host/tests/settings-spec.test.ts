import type { AgentSettingsField } from "@pe/agent-contracts/agent-settings";
import { expect, test } from "vite-plus/test";
import { settingsSpec } from "../src/engine/settings-spec.ts";

const fieldShape = ({ path, type, nullable, minimum, maximum }: AgentSettingsField) =>
  [
    path.join("."),
    type,
    nullable ? "nullable" : "",
    minimum === undefined ? "" : `min=${minimum}`,
    maximum === undefined ? "" : `max=${maximum}`,
  ]
    .filter(Boolean)
    .join(" ");

test("pins the editable general and driver fields derived from T3", () => {
  const { source, general, drivers } = settingsSpec();
  const sections = [
    [source.tag],
    ["general", ...general.map(fieldShape)],
    ...drivers.map(({ driver, fields }) => [driver, ...fields.map(fieldShape)]),
  ];
  expect(sections.map((section) => section.join("\n")).join("\n\n")).toMatchInlineSnapshot(`
    "v0.1.13

    general
    responseStreamingMode choice
    continueThreadsAfterServerUpdate boolean
    idleCompaction choice
    snoozeLimitedThreads boolean
    autoResumeLimitedThreads boolean
    sidebarAutoSettleAfterDays number nullable min=1 max=90
    sidebarAutoSettleOnMerge boolean
    promptSuggestionsEnabled boolean
    threadTitleInstructions string

    codex
    binaryPath string
    homePath string
    shadowHomePath string
    launchArgs string
    setupMode choice
    enabled boolean
    customModels json

    claudeAgent
    binaryPath string
    homePath string
    autoCompactWindow string
    idleCompaction choice
    launchArgs string
    enabled boolean
    customModels json"
  `);
});
