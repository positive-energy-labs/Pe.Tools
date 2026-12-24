import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

const repo = resolve(import.meta.dirname, "../../../..");
const HOME = "dotnet/Pe.Shared.RevitData/Ducts/DuctContracts.cs";
const DEFAULTS = /DuctParameterSlots Defaults = new\([^;]*\);/;
const firmNames = (text: string) => text.match(/(?<!\w)PE_(?:[A-Z]_\w*|\w*[a-z]\w*|(?= ))/g) ?? [];
const isTest = (file: string) =>
  /\.Tests\/|(?:^|\/)tests\/|\.test\.|\.fixture\.|\/fixtures\/|\/journeys\//.test(file);

it("tells a firm parameter name from Pe's own names and environment variables", () => {
  const firm = ["PE_G___TagInstance", "PE_M_Fan_AirFlow", "PE_E_", "PE_Airflow", "PE_ "];
  for (const name of firm) expect(firmNames(`Lookup("${name}")`), name).toHaveLength(1);
  for (const name of ["_PE_DuctLosses", "Pe_Catalog", "PE_TOOLS_HOME", "PE_LANE", "local PE_*"])
    expect(firmNames(name), name).toEqual([]);
});

it("shipped code names a firm parameter only in the default table", () => {
  const files = execFileSync("git", ["grep", "-lIE", "PE_", "--", "dotnet", "ts", "examples"], {
    cwd: repo,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file && !isTest(file));
  expect(files).toContain(HOME);
  const text = (file: string) => readFileSync(resolve(repo, file), "utf8");
  expect(firmNames(DEFAULTS.exec(text(HOME))?.[0] ?? "")).not.toEqual([]);
  const found = files.flatMap((file) =>
    firmNames(file === HOME ? text(file).replace(DEFAULTS, "") : text(file)).map(
      (name) => `${file}: ${name}`,
    ),
  );
  expect(
    found,
    "Read the configured name from DuctParameterSlots (snapshot.slots) instead of writing one here",
  ).toEqual([]);
});
