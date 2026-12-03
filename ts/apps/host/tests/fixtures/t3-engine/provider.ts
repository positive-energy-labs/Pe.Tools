import { laneRoute } from "../../../src/engine/lanes.ts";
import { inferenceDerivations } from "../../../src/engine/inference-secrets.ts";
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * `root`, ready to stand in as a child's USERPROFILE. Windows PowerShell started without
 * LOCALAPPDATA (the T3 sidecar's keep-awake child) finds its local app data under USERPROFILE and,
 * when that folder is missing, writes `Microsoft/Windows/PowerShell/ModuleAnalysisCache` into its
 * working directory: the checkout. With the folder in place the cache stays in the temp root.
 */
export function fixtureHome(root: string) {
  mkdirSync(join(root, "AppData", "Local"), { recursive: true });
  return root;
}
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
  const { stdout: git } = await exec(
    windows ? "where.exe" : "which",
    [windows ? "git.exe" : "git"],
    {
      timeout: 10_000,
      windowsHide: true,
    },
  );
  const toolPaths = [
    dirname(git.trim().split(/\r?\n/, 1)[0]!),
    ...(windows ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : []),
  ];
  const providerNames = ["codex", "claude"].flatMap((name) =>
    (windows ? ["", ".exe", ".com", ".cmd", ".bat"] : [""]).map((ext) => name + ext),
  );
  for (const folder of toolPaths) {
    const exposed = await Promise.all(
      providerNames.map((name) =>
        access(join(folder, name)).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (exposed.some(Boolean))
      throw Error("A fixture tool directory also contains a real provider");
  }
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
        'if [ "$1" = --version ]; then version=0.159.0; if [ -f "$0.fixture-version" ]; then version=$(cat "$0.fixture-version"); fi; echo "codex-cli $version"; exit 0; fi',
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
      // The fake launcher uses Node by absolute path. Fixture MCP writes also need Git.
      PATH: [root, ...toolPaths].join(delimiter),
      HOME: root,
      USERPROFILE: fixtureHome(root),
      CODEX_HOME: join(root, "isolated-codex"),
      CLAUDE_CONFIG_DIR: join(root, "isolated-claude"),
      npm_config_offline: "true",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      OPENAI_BASE_URL: "http://127.0.0.1:1",
      PE_TEST_CODEX_NODE: process.execPath,
      PE_TEST_CODEX_SCRIPT: fileURLToPath(new URL("./fixture-codex.mjs", import.meta.url)),
      PE_TEST_CODEX_ROOT: root,
      PE_TEST_CODEX_TOOL_PATH: toolPaths.join(delimiter),
    },
  };
}
