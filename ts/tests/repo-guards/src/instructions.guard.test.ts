import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expect, it } from "vite-plus/test";

const root = resolve(import.meta.dirname, "../../../..");
const run = (command: string, args: string[]) =>
  spawnSync(command, args, { cwd: root, encoding: "utf8" });

const vendored = /\/skills\/(modern-web-guidance|chrome-extensions)\/|LEDGER\.md$/;
const files = run("git", ["ls-files", "*AGENTS.md", ".agents/*.md", "docs/ARCHITECTURE.md"])
  .stdout.split("\n")
  .filter((file) => file && !vendored.test(file) && existsSync(resolve(root, file)));
const lines = files.flatMap((file) =>
  readFileSync(resolve(root, file), "utf8")
    .split("\n")
    .map((text, index) => ({ file, text, at: `${file}:${index + 1}` })),
);

it("links in agent instructions resolve", () => {
  expect(files).toContain("AGENTS.md");
  const dead = lines.flatMap(({ file, text, at }) =>
    [...text.matchAll(/\]\(([^)\s#]+)[^)]*\)/g)]
      .map(([, link]) => link!)
      .filter((link) => !/^[a-z]+:|[<{]|^\/abs\//.test(link))
      .filter((link) => !existsSync(resolve(root, dirname(file), link)))
      .map((link) => `${at} ${link}`),
  );
  expect(dead).toEqual([]);
});

it("pe-revit options in agent instructions exist in the pinned tool", () => {
  const help = new Map<string, string>();
  const helpFor = (command: string) => {
    if (!help.has(command)) {
      const args = ["tool", "run", "pe-revit", "--", ...command.split(" "), "--help"];
      help.set(command, run("dotnet", args).stdout);
    }
    return help.get(command)!;
  };
  const unknown = lines.flatMap(({ text, at }) =>
    [...text.matchAll(/pe-revit (?:-- )?((?:test|(?:session|doc|sdk) [a-z]+)\b)([^`|]*)/g)].flatMap(
      ([, command, rest]) =>
        [...rest!.matchAll(/(?<=\s)--[a-z][a-z-]*/g)]
          .map(([option]) => option)
          .filter((option) => option !== "--json" && !helpFor(command!).includes(option))
          .map((option) => `${at} ${command} ${option}`),
    ),
  );
  expect(unknown).toEqual([]);
});
