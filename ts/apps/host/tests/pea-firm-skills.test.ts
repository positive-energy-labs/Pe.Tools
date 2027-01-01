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

async function openHost(options: {
  setupHomes?: (homes: { userHome: string; firmHome: string; isolatedRoot: string }) => void;
  projectHome?: string | null;
  walkHome?: PackageDiscoveryOptions["walkHome"];
}) {
  const host = await bootHost({
    setupHomes: options.setupHomes,
    projectHome: options.projectHome,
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
    sharedSkills: [
      {
        card: "skill:@firm-standards/skills/parameter-standards",
        home: "firm",
        description:
          "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
      },
    ],
  });
  expect(opening.parsed).not.toHaveProperty("sharedSkillsNotice");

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
  expect(updated.parsed.sharedSkills).toEqual([
    {
      card: "skill:@firm-standards/skills/parameter-standards",
      home: "firm",
      description:
        "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
    },
    {
      card: "skill:@firm-standards/skills/sheet-naming",
      home: "firm",
      description: "Sheet numbering rules.",
    },
  ]);
}, 60_000);

test("opening find returns an empty list with no notice when the firm home has no skills", async () => {
  const { pea } = await openHost({});
  const opening = await pea.callTool("find", {});
  expect(opening.isError, opening.text).toBe(false);
  expect(opening.parsed.sharedSkills).toEqual([]);
  expect(opening.parsed).not.toHaveProperty("sharedSkillsNotice");
}, 60_000);

test("opening find succeeds quickly and says firm rules could not be read when the firm home is missing", async () => {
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
  expect(opening.parsed.sharedSkills).toEqual([]);
  expect(opening.parsed.sharedSkillsNotice).toMatch(/Firm rules could not be read/i);
}, 60_000);

test("opening find succeeds quickly and says firm rules could not be read when the firm Pods folder is unreadable", async () => {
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
  expect(opening.parsed.sharedSkills).toEqual([]);
  expect(opening.parsed.sharedSkillsNotice).toMatch(/Firm rules could not be read/i);
}, 60_000);

test("opening find does not stall on a slow firm drive on cold start or warm refresh", async () => {
  let firmPods = "";
  const delay = (ms: number, signal: AbortSignal) =>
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

  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      firmPods = join(firmHome, "Pods");
      writeSkillPod(firmPods, "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
    },
    walkHome: async (root, signal, prev) => {
      if (resolve(root) === resolve(firmPods)) await delay(5_000, signal);
      return walkPodsHome(root, signal, prev);
    },
  });

  const firstStart = performance.now();
  const first = await pea.callTool("find", {});
  const firstMs = performance.now() - firstStart;
  expect(first.isError, first.text).toBe(false);
  expect(firstMs).toBeLessThan(2_000);
  expect(first.parsed.sharedSkills).toEqual([]);
  expect(first.parsed.sharedSkillsNotice).toMatch(
    /Firm rules could not be read:.*did not answer in time/i,
  );

  const secondStart = performance.now();
  const second = await pea.callTool("find", {});
  const secondMs = performance.now() - secondStart;
  expect(second.isError, second.text).toBe(false);
  expect(secondMs).toBeLessThan(250);
  expect(second.parsed.sharedSkillsNotice).toMatch(/Firm rules could not be read/i);
}, 60_000);

test("opening find does not stall when a warm firm drive becomes slow during refresh", async () => {
  let firmPods = "";
  let slow = false;
  const delay = (ms: number, signal: AbortSignal) =>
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

  const { pea } = await openHost({
    setupHomes: ({ firmHome }) => {
      firmPods = join(firmHome, "Pods");
      writeSkillPod(firmPods, "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
    },
    walkHome: async (root, signal, prev) => {
      if (slow && resolve(root) === resolve(firmPods)) await delay(5_000, signal);
      return walkPodsHome(root, signal, prev);
    },
  });

  const warm = await pea.callTool("find", {});
  expect(warm.isError, warm.text).toBe(false);
  expect(warm.parsed.sharedSkills).toHaveLength(1);
  expect(warm.parsed).not.toHaveProperty("sharedSkillsNotice");

  slow = true;
  writeSkillPod(firmPods, "firm-standards", [
    { name: "parameter-standards", content: `${VOLTAGE_CARD}\nUpdated.\n` },
  ]);

  const started = performance.now();
  const stalled = await pea.callTool("find", {});
  const elapsedMs = performance.now() - started;
  expect(stalled.isError, stalled.text).toBe(false);
  expect(elapsedMs).toBeLessThan(2_000);
  expect(stalled.parsed.sharedSkillsNotice).toMatch(
    /Firm rules could not be read:.*did not answer in time/i,
  );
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
  const shared = opening.parsed.sharedSkills as Array<{
    card: string;
    home: string;
    description: string;
  }>;
  expect(shared).toHaveLength(20);
  expect(shared[0]).toEqual({
    card: "skill:@firm-library/skills/rule-01",
    home: "firm",
    description: "Standard rule number 01.",
  });
  expect(shared[19]).toEqual({
    card: "skill:@firm-library/skills/rule-20",
    home: "firm",
    description: "Standard rule number 20.",
  });
  expect(opening.parsed.sharedSkillsNotice).toBe(
    "Showing 20 of 25 firm and project skills; search find({query}) for the rest.",
  );
}, 60_000);

test("opening find also lists project-home skills ahead of firm skills and opens them live", async () => {
  const { pea } = await openHost({
    projectHome: "Projects/JobA",
    setupHomes: ({ firmHome, isolatedRoot }) => {
      writeSkillPod(join(firmHome, "Pods"), "firm-standards", [
        { name: "parameter-standards", content: VOLTAGE_CARD },
      ]);
      const projectPods = join(
        isolatedRoot,
        "shared-drive",
        "Projects",
        "JobA",
        "Pe.Tools",
        "Pods",
      );
      writeSkillPod(projectPods, "job-standards", [
        {
          name: "job-tags",
          content:
            "---\nname: job-tags\ndescription: Project-specific equipment tagging convention.\n---\nPrefix rooftop units with RTU-N.\n",
        },
      ]);
    },
  });
  const opening = await pea.callTool("find", {});
  expect(opening.isError, opening.text).toBe(false);
  expect(opening.parsed.sharedSkills).toEqual([
    {
      card: "skill:@job-standards/skills/job-tags",
      home: "project",
      description: "Project-specific equipment tagging convention.",
    },
    {
      card: "skill:@firm-standards/skills/parameter-standards",
      home: "firm",
      description:
        "Firm standards for filling and checking equipment schedules and parameter values against submittals (including nominal voltage conventions).",
    },
  ]);
  expect(opening.parsed).not.toHaveProperty("sharedSkillsNotice");

  const card = await pea.callTool("find", { card: "skill:@job-standards/skills/job-tags" });
  expect(card.isError, card.text).toBe(false);
  expect(card.text).toContain("Prefix rooftop units with RTU-N.");
}, 60_000);
