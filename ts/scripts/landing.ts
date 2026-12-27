import { execFileSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import type { Stage, StageResult } from "./stages.ts";

const label = "verify:land";
const summaries = [
  /^ *Tests {2}(?<parts>.+) \((?<total>\d+)\)$/gm,
  /^[ℹ#] tests (?<total>\d+)\n(?<parts>(?:[ℹ#] [a-z_]+ [\d.]+\n?)+)/gm,
  /^(?:Passed|Failed|Skipped)! +- (?<parts>.+), Total: +(?<total>\d+)/gm,
];
const outcomes = {
  passed: /(\d+) passed|\bpass(?:ed:)? +(\d+)/gi,
  failed: /(\d+) failed|\b(?:fail(?:ed:)?|cancelled) +(\d+)/gi,
  skipped: /(\d+) (?:skipped|todo)|\b(?:skipped:?|todo) +(\d+)/gi,
};

function git(checkout: string, ...args: string[]) {
  return execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trimEnd();
}
const headOf = (checkout: string) => git(checkout, "rev-parse", "HEAD");
const changesIn = (checkout: string) =>
  git(checkout, "status", "--porcelain", "--untracked-files=all");

export function cleanCommit(checkout: string): string {
  const changes = changesIn(checkout);
  if (changes) {
    console.error(
      `== ${label}: REFUSED, nothing ran: commit or remove these changes first\n${changes}`,
    );
    process.exit(1);
  }
  return headOf(checkout);
}

function readCounts(output: string) {
  const text = stripVTControlCharacters(output).replaceAll("\r", "");
  return summaries
    .flatMap((summary) => [...text.matchAll(summary)])
    .map(({ groups }) => {
      const count = (outcome: RegExp) =>
        [...(groups?.parts ?? "").matchAll(outcome)].reduce(
          (sum, [, before, after]) => sum + Number(before ?? after),
          0,
        );
      const passed = count(outcomes.passed);
      const failed = count(outcomes.failed);
      const skipped = count(outcomes.skipped);
      return { passed, failed, skipped, total: Number(groups?.total) };
    });
}

function judge(suite: Stage, result: StageResult | undefined) {
  if (!result) return { green: false, text: "NOT RUN, an earlier stage is red" };
  const runs = readCounts(result.output);
  const sum = (key: "passed" | "failed" | "skipped") =>
    runs.reduce((total, run) => total + run[key], 0);
  const problems = [
    runs.length !== suite.summaries &&
      `NO READABLE COUNT: ${runs.length} of ${suite.summaries} test summaries found`,
    runs.some((run) => run.passed + run.failed + run.skipped !== run.total) &&
      "NO READABLE COUNT: the parts do not add up to the total",
    runs.some((run) => run.passed + run.failed === 0) && "NO TEST RAN",
    !result.green && "the command failed",
  ].filter((problem) => problem !== false);
  const skipped = sum("skipped");
  const counts = `${sum("passed")} passed, ${sum("failed")} failed, ${skipped} ${skipped ? "SKIPPED" : "skipped"}`;
  return {
    green: !problems.length && !sum("failed"),
    text: [runs.length ? counts : "no counts", ...problems].join("; "),
  };
}

export function reportLanding(
  checkout: string,
  commit: string,
  stages: readonly Stage[],
  results: readonly StageResult[],
): boolean {
  const red: string[] = [];
  const line = (name: string, green: boolean, text: string) => {
    if (!green) red.push(name);
    console.log(`${green ? "GREEN" : "RED  "}  ${commit}  ${name}: ${text}`);
  };
  const resultOf = ({ name }: Stage) => results.find((result) => result.name === name);
  const checks = stages.filter(({ summaries: expected }) => !expected);
  const passed = checks.filter((stage) => resultOf(stage)?.green).map(({ name }) => name);
  console.log(`\n== ${label}: summary`);
  if (passed.length) line(`${passed.length} checks without test counts`, true, passed.join(", "));
  for (const stage of checks) {
    const result = resultOf(stage);
    if (!result?.green)
      line(stage.name, false, result ? "the command failed" : "NOT RUN, an earlier stage is red");
  }
  for (const stage of stages.filter(({ summaries: expected }) => expected)) {
    const { green, text } = judge(stage, resultOf(stage));
    line(stage.name, green, text);
  }
  const head = headOf(checkout);
  const changes = changesIn(checkout);
  const moved = [
    head !== commit && `HEAD moved to ${head}`,
    changes && `files changed\n${changes}`,
  ].filter(Boolean);
  if (moved.length) line("checkout", false, moved.join("; "));
  console.log(
    red.length
      ? `\n== ${label}: RED, do not land ${commit}: ${red.join(", ")}`
      : `\n== ${label}: GREEN, ${commit} is ready to land`,
  );
  return !red.length;
}
