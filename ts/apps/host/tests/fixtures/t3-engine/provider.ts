import { laneRoute } from "../../../src/engine/lanes.ts";
import { inferenceDerivations } from "../../../src/engine/inference-secrets.ts";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const fixture = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const fixtureDerivations = inferenceDerivations(Buffer.alloc(32, 42));
export const fixtureGatewayLane = (
  engine: "codex" | "claude",
  gateway: string,
  credential: "subscription" | "gateway-key",
) => ({
  ...laneRoute(
    engine,
    { gateway, credential },
    fixtureDerivations.gatewaySetup(engine, credential, gateway),
  ),
  gatewayRef: fixtureDerivations.gatewayReference(gateway),
});
export const fixtureLanes = [
  laneRoute("codex", { gateway: "", credential: "subscription" }),
  laneRoute("claude", { gateway: "", credential: "subscription" }),
] as const;
export const fixtureModel = { instanceId: fixtureLanes[0].instanceId, model: "o4-mini" };
export const fixtureChoice = { lane: fixtureModel.instanceId, model: fixtureModel.model };

export async function fixtureProvider(root: string, binary = "fixture-codex") {
  const windows = process.platform === "win32";
  const binaryPath = join(root, windows ? `${binary}.exe` : binary);
  if (windows) {
    const compiler = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe",
    );
    await exec(compiler, ["/nologo", `/out:${binaryPath}`, fixture("fixture-codex.cs")], {
      timeout: 10_000,
      windowsHide: true,
    });
  } else {
    await writeFile(
      binaryPath,
      [
        "#!/bin/sh",
        'if [ "$1" = --version ]; then echo "codex-cli 0.159.0"; exit 0; fi',
        'if [ "$1" = app-server ]; then PE_TEST_CODEX_ARGV="$*" exec "$PE_TEST_CODEX_NODE" "$PE_TEST_CODEX_SCRIPT"; fi',
        'case " $* " in *" mcp list --json "*) echo "[]"; exit 0;; esac',
        'if [ "$1" = exec ]; then',
        "  cat >/dev/null",
        '  while [ "$#" -gt 1 ] && [ "$1" != --output-last-message ]; do shift; done',
        `  if [ "$1" = --output-last-message ]; then echo '{"title":"Duct sizing summary"}' > "$2"; fi`,
        "fi",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
  }
  return {
    binaryPath,
    env: {
      PE_TEST_CODEX_NODE: process.execPath,
      PE_TEST_CODEX_SCRIPT: fileURLToPath(new URL("./fixture-codex.mjs", import.meta.url)),
      PE_TEST_CODEX_ROOT: root,
    },
  };
}
