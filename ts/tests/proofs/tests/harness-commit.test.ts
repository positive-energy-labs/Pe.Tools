import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { harnessFor } from "../src/harness-commit.ts";

const TEST = "ts/tests/proofs/src/hold.ts";
const PRODUCT = "ts/apps/host/src/app.ts";

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), "pe-harness-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const person = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const git = (...args: string[]) =>
    execFileSync("git", [...person, ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
    git("add", "-A");
    git("commit", "-qm", path);
    return git("rev-parse", "HEAD");
  };
  return { cwd, git, commit, installed: commit(PRODUCT, "a long enough product file\n") };
}

test("a hold runs from the installed commit, or one that adds only harness changes", () => {
  const { cwd, commit, installed } = repository();
  expect(harnessFor(installed, cwd)).toBe(installed);
  const head = commit(TEST, "hold");
  expect(harnessFor(installed, cwd)).toBe(head);
});

test("a hold refuses a commit that changes a product file", () => {
  const { cwd, commit, installed } = repository();
  commit(TEST, "hold");
  commit(PRODUCT, "b");
  expect(() => harnessFor(installed, cwd)).toThrow(`outside ts/tests/proofs/: ${PRODUCT}`);
});

test("a hold refuses a product file moved into the harness", () => {
  const { cwd, git, installed } = repository();
  mkdirSync(join(cwd, dirname(TEST)), { recursive: true });
  git("mv", PRODUCT, TEST);
  git("commit", "-qm", "move");
  expect(() => harnessFor(installed, cwd)).toThrow(`outside ts/tests/proofs/: ${PRODUCT}`);
});

test("a hold refuses an installed commit that is not an ancestor", () => {
  const { cwd, git, commit, installed } = repository();
  const ahead = commit(TEST, "installed elsewhere");
  git("checkout", "-q", "-b", "other", installed);
  commit(TEST, "hold");
  expect(() => harnessFor(ahead, cwd)).toThrow("not an ancestor");
  expect(() => harnessFor("0".repeat(40), cwd)).toThrow("not an ancestor");
});
