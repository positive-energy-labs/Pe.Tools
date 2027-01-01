import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, onTestFinished, test } from "vite-plus/test";
import {
  stopPackageDiscovery,
  walkPodsHome,
  type PackageDiscoveryOptions,
} from "../src/pod-index.ts";
import { bootHost, jsonReply, openMcpSession } from "./action-host.ts";

afterEach(() => {
  stopPackageDiscovery();
});

const VOLTAGE_CARD = `---
name: parameter-standards
description: Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).
finds: equipment schedule, fill equipment schedule, check equipment schedule, voltage standard
---

# Parameter standards

## Voltage
Schedule the nominal service voltage: 115 V is 120 V, 230 V is 240 V, 460 V is 480 V.
`;

function writeSkillPod(
  podsRoot: string,
  podId: string,
  skills: ReadonlyArray<{ name: string; content: string }>,
) {
  const dir = join(podsRoot, podId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "pod.json"),
    JSON.stringify({
      schemaVersion: 2,
      id: podId,
      name: podId,
      version: "0.1.0",
      description: `${podId} standards`,
      entrypoints: [],
    }),
  );
  for (const skill of skills) {
    const skillDir = join(dir, "skills", skill.name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), skill.content);
  }
}

const abortableDelay = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    if (signal.aborted) return fail(signal.reason);
    const timer = setTimeout(done, ms);
    timer.unref();
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        fail(signal.reason);
      },
      { once: true },
    );
  });

async function openHost(options: {
  setupHomes?: (homes: { userHome: string; firmHome: string; isolatedRoot: string }) => void;
  walkHome?: PackageDiscoveryOptions["walkHome"];
}) {
  const host = await bootHost({
    setupHomes: options.setupHomes,
    walkHome: options.walkHome,
    mcpSessions: new Map([
      [
        "pea-bearer",
        {
          thread: "thr-firm-skills",
          turn: "turn-firm-skills",
          stopRequested: false,
          ancestors: [],
          initiatingRole: "owner" as const,
        },
      ],
    ]),
    exchange: (_session, request) => {
      const { requestId, key } = JSON.parse(request.body || "{}");
      return jsonReply(
        { requestId, key, verdict: "failed", code: "Unavailable", detail: key },
        409,
      );
    },
  });
  onTestFinished(() => host.close());
  const pea = await openMcpSession(host.baseUrl, { authorization: "Bearer pea-bearer" });
  return { host, pea };
}

test("opening find lists firm skills live, omits user/product skills, and opens the card", async () => {
  let firmPods = "";
  const { pea } = await openHost({
    setupHomes: ({ userHome, firmHome }) => {
      firmPods = join(firmHome, "Pods");
      writeSkillPod(firmPods, "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
      mkdirSync(join(userHome, "Skills", "personal-note"), { recursive: true });
      writeFileSync(
        join(userHome, "Skills", "personal-note", "SKILL.md"),
        "---\nname: personal-note\ndescription: Personal habit.\n---\nBody.\n",
      );
    },
  });
  const started = performance.now();
  const opening = await pea.callTool("find", {});
  const elapsedMs = performance.now() - started;
  expect(opening.isError, opening.text).toBe(false);
  expect(elapsedMs).toBeLessThan(1_000);
  expect(opening.parsed).toMatchObject({
    firmSkills: [
      {
        card: "skill:@firm-standards/skills/parameter-standards",
        description:
          "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
      },
    ],
  });
  expect(opening.parsed).not.toHaveProperty("firmSkillsNotice");

  const card = await pea.callTool("find", {
    card: "skill:@firm-standards/skills/parameter-standards",
  });
  expect(card.isError, card.text).toBe(false);
  expect(card.text).toContain("460 V is 480 V");

  writeSkillPod(firmPods, "firm-standards", [
    { name: "parameter-standards", content: VOLTAGE_CARD },
    {
      name: "sheet-naming",
      content: "---\nname: sheet-naming\ndescription: Sheet numbering rules.\n---\nUse M-101.\n",
    },
  ]);
  const updated = await pea.callTool("find", {});
  expect(updated.isError, updated.text).toBe(false);
  expect(updated.parsed.firmSkills).toEqual([
    {
      card: "skill:@firm-standards/skills/parameter-standards",
      description:
        "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
    },
    {
      card: "skill:@firm-standards/skills/sheet-naming",
      description: "Sheet numbering rules.",
    },
  ]);
}, 60_000);

test("opening find returns an empty list with no notice when the firm home has no skills", async () => {
  const { pea } = await openHost({});
  const opening = await pea.callTool("find", {});
  expect(opening.isError, opening.text).toBe(false);
  expect(opening.parsed.firmSkills).toEqual([]);
  expect(opening.parsed).not.toHaveProperty("firmSkillsNotice");
}, 60_000);

test("opening find waits up to 2 s for a cloud-synced firm drive answering in 0.8 s", async () => {
  let firmPods = "";
  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      firmPods = join(firmHome, "Pods");
      writeSkillPod(firmPods, "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
    },
    walkHome: async (root, signal, prev) => {
      if (resolve(root) === resolve(firmPods)) await abortableDelay(800, signal);
      return walkPodsHome(root, signal, prev);
    },
  });
  const opening = await pea.callTool("find", {});
  expect(opening.isError, opening.text).toBe(false);
  expect(opening.parsed.firmSkills).toEqual([
    {
      card: "skill:@firm-standards/skills/parameter-standards",
      description:
        "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
    },
  ]);
  expect(opening.parsed).not.toHaveProperty("firmSkillsNotice");
}, 60_000);

test("opening find succeeds quickly and tells Pea what to do when the firm home is missing", async () => {
  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      rmSync(firmHome, { recursive: true, force: true });
    },
  });
  const started = performance.now();
  const opening = await pea.callTool("find", {});
  const elapsedMs = performance.now() - started;
  expect(opening.isError, opening.text).toBe(false);
  expect(elapsedMs).toBeLessThan(1_000);
  expect(opening.parsed.firmSkills).toEqual([]);
  expect(opening.parsed.firmSkillsNotice).toMatch(/Firm rules could not be read/i);
  expect(opening.parsed.firmSkillsNotice).toMatch(/call find\(\) again before writing values/i);
  expect(opening.parsed.firmSkillsNotice).toMatch(/tell the person/i);
}, 60_000);

test("opening find succeeds quickly and tells Pea what to do when the firm Pods folder is unreadable", async () => {
  let blocked = "";
  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      blocked = join(firmHome, "Pods");
      mkdirSync(blocked, { recursive: true });
      chmodSync(blocked, 0);
    },
  });
  onTestFinished(() => {
    try {
      chmodSync(blocked, 0o700);
    } catch {}
  });
  const started = performance.now();
  const opening = await pea.callTool("find", {});
  const elapsedMs = performance.now() - started;
  expect(opening.isError, opening.text).toBe(false);
  expect(elapsedMs).toBeLessThan(1_000);
  expect(opening.parsed.firmSkills).toEqual([]);
  expect(opening.parsed.firmSkillsNotice).toMatch(/Firm rules could not be read/i);
  expect(opening.parsed.firmSkillsNotice).toMatch(/call find\(\) again before writing values/i);
}, 60_000);

test("opening find bounds a slow firm drive to 2 s on cold start and answers immediately while stalled", async () => {
  let firmPods = "";
  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      firmPods = join(firmHome, "Pods");
      writeSkillPod(firmPods, "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
    },
    walkHome: async (root, signal, prev) => {
      if (resolve(root) === resolve(firmPods)) await abortableDelay(8_000, signal);
      return walkPodsHome(root, signal, prev);
    },
  });

  const firstStart = performance.now();
  const first = await pea.callTool("find", {});
  const firstMs = performance.now() - firstStart;
  expect(first.isError, first.text).toBe(false);
  expect(firstMs).toBeLessThan(4_000);
  expect(first.parsed.firmSkills).toEqual([]);
  expect(first.parsed.firmSkillsNotice).toMatch(
    /Firm rules could not be read.*did not answer in time/i,
  );
  expect(first.parsed.firmSkillsNotice).toMatch(/call find\(\) again before writing values/i);

  const secondStart = performance.now();
  const second = await pea.callTool("find", {});
  const secondMs = performance.now() - secondStart;
  expect(second.isError, second.text).toBe(false);
  expect(secondMs).toBeLessThan(250);
  expect(second.parsed.firmSkillsNotice).toMatch(/Firm rules could not be read/i);
}, 60_000);

test("a later find keeps already-read firm rules when the drive becomes slow", async () => {
  let firmPods = "";
  let slow = false;
  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      firmPods = join(firmHome, "Pods");
      writeSkillPod(firmPods, "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
    },
    walkHome: async (root, signal, prev) => {
      if (slow && resolve(root) === resolve(firmPods)) await abortableDelay(8_000, signal);
      return walkPodsHome(root, signal, prev);
    },
  });

  const expected = [
    {
      card: "skill:@firm-standards/skills/parameter-standards",
      description:
        "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
    },
  ];
  const warm = await pea.callTool("find", {});
  expect(warm.isError, warm.text).toBe(false);
  expect(warm.parsed.firmSkills).toEqual(expected);
  expect(warm.parsed).not.toHaveProperty("firmSkillsNotice");

  slow = true;
  writeSkillPod(firmPods, "firm-standards", [
    { name: "parameter-standards", content: `${VOLTAGE_CARD}\nUpdated.\n` },
  ]);
  const slowStart = performance.now();
  const stalled = await pea.callTool("find", {});
  const slowMs = performance.now() - slowStart;
  expect(stalled.isError, stalled.text).toBe(false);
  expect(slowMs).toBeLessThan(4_000);
  expect(stalled.parsed.firmSkills).toEqual(expected);
  expect(stalled.parsed.firmSkillsNotice).toMatch(/may be out of date/i);
  expect(stalled.parsed.firmSkillsNotice).toMatch(/call find\(\) again before writing values/i);
}, 60_000);

test("a later find keeps already-read firm rules and serves the card when the firm folder disappears", async () => {
  let firmDir = "";
  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      firmDir = firmHome;
      writeSkillPod(join(firmHome, "Pods"), "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
    },
  });

  const expected = [
    {
      card: "skill:@firm-standards/skills/parameter-standards",
      description:
        "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
    },
  ];
  const warm = await pea.callTool("find", {});
  expect(warm.isError, warm.text).toBe(false);
  expect(warm.parsed.firmSkills).toEqual(expected);
  expect(warm.parsed).not.toHaveProperty("firmSkillsNotice");

  rmSync(firmDir, { recursive: true, force: true });
  const gone = await pea.callTool("find", {});
  expect(gone.isError, gone.text).toBe(false);
  expect(gone.parsed.firmSkills).toEqual(expected);
  expect(gone.parsed.firmSkillsNotice).toMatch(/may be out of date/i);
  expect(gone.parsed.firmSkillsNotice).toMatch(/call find\(\) again before writing values/i);
  expect(gone.parsed.firmSkillsNotice).toMatch(/tell the person/i);

  const cardWhileGone = await pea.callTool("find", {
    card: "skill:@firm-standards/skills/parameter-standards",
  });
  expect(cardWhileGone.isError, cardWhileGone.text).toBe(false);
  expect(cardWhileGone.text).toContain("460 V is 480 V");
}, 60_000);

test("opening find bounds a firm with many skills and says when it cut", async () => {
  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      const skills = Array.from({ length: 25 }, (_, i) => {
        const n = String(i + 1).padStart(2, "0");
        return {
          name: `rule-${n}`,
          content: `---\nname: rule-${n}\ndescription: Standard rule number ${n}.\n---\nRule ${n}.\n`,
        };
      });
      writeSkillPod(join(firmHome, "Pods"), "firm-library", skills);
    },
  });
  const opening = await pea.callTool("find", {});
  expect(opening.isError, opening.text).toBe(false);
  const skills = opening.parsed.firmSkills as Array<{ card: string; description: string }>;
  expect(skills).toHaveLength(20);
  expect(skills[0]).toEqual({
    card: "skill:@firm-library/skills/rule-01",
    description: "Standard rule number 01.",
  });
  expect(skills[19]).toEqual({
    card: "skill:@firm-library/skills/rule-20",
    description: "Standard rule number 20.",
  });
  expect(opening.parsed.firmSkillsNotice).toBe(
    "Showing 20 of 25 firm skills; search find({query}) for the rest.",
  );
}, 60_000);
