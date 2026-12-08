import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vite-plus/test";

test("Navigate and Handoff handlers open no Revit transactions", () => {
  const cwd = fileURLToPath(new URL("../../../../", import.meta.url));
  const sources = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", "dotnet/*.cs"],
    { cwd, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter((path) => !/^dotnet\/[^/]*Tests\//.test(path));
  const guard = fileURLToPath(new URL("./FindTransactionGuard.cs", import.meta.url));
  execFileSync("dotnet", ["run", "--file", guard], {
    cwd,
    encoding: "utf8",
    input: sources.join("\n"),
    timeout: 90_000,
  });
}, 95_000);
