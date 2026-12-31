import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const MODELS = {
  sol: { instance: "sol", model: "gpt-6.2-sol" },
  sonnet: { instance: "sonnet", model: "claude-sonnet-5-6" },
} as const;
const REFUSED = ["t3-code-direct", "claude-artifacts", "claude-code-remote"];
export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const run = (command: string, ...argv: string[]) =>
  execFileSync(command, argv, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 26,
  }).trim();
const atCommit = (commit: string, path: string) =>
  run("git", "-C", import.meta.dirname, "show", `${commit}:${path}`);

const pinSchema = z.object({
  payloads: z.array(
    z.looseObject({
      name: z.string(),
      archive: z.string().optional(),
      sha256: z.string().optional(),
    }),
  ),
});
async function productT3(commit: string) {
  const { payloads } = pinSchema.parse(JSON.parse(atCommit(commit, "product.payloads.json")));
  const pin = payloads.find(({ name }) => name === "t3");
  if (!pin?.archive || !pin.sha256) throw Error(`${commit} pins no T3 runtime`);
  const home = join(homedir(), ".cache/pea-turn");
  const ready = join(home, pin.sha256);
  if (!existsSync(ready)) {
    mkdirSync(home, { recursive: true });
    const scratch = mkdtempSync(join(home, "fetch-"));
    const reply = await fetch(pin.archive);
    const packed = Buffer.from(await reply.arrayBuffer());
    if (hash(packed) !== pin.sha256) throw Error(`The T3 archive ${commit} pins has another hash`);
    writeFileSync(join(scratch, "t3.tar.gz"), packed);
    run("tar", "xzf", join(scratch, "t3.tar.gz"), "-C", scratch, "dist");
    rmSync(join(scratch, "t3.tar.gz"));
    const native = globSync(join(homedir(), ".t3/runtime/versions/*/.install-complete"))
      .toSorted()
      .at(-1);
    if (!native) throw Error("Install T3 on this machine: its native modules are borrowed");
    for (const each of ["node_modules", "resource-monitor"])
      cpSync(join(dirname(native), each), join(scratch, each), { recursive: true });
    renameSync(scratch, ready);
  }
  return { bin: join(ready, "dist/bin.mjs"), sha256: pin.sha256 };
}

const helloSchema = z.object({ result: z.object({ instructions: z.string().min(1) }) });
async function peaOf(commit: string, mcp: string) {
  const reply = await fetch(mcp, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "pea-turn", version: "1" },
      },
    }),
  });
  const { instructions } = helloSchema.parse(await reply.json()).result;
  const plugin = atCommit(commit, "ts/apps/host/src/plugin.ts");
  const list = /peaDroppedT3Tools = \[([^\]]+)\]/.exec(plugin)?.[1];
  const threshold = /claudeAutoCompactThreshold: ([\d_]+)/.exec(plugin)?.[1];
  if (!list || !threshold) throw Error(`${commit} registers its agent in another way`);
  return {
    instructions,
    claudeAutoCompactThreshold: Number(threshold.replaceAll("_", "")),
    droppedT3Tools: [...list.matchAll(/"(\w+)"/g)].map(([, name]) => name!),
  };
}

type Settings = {
  providerInstances?: Record<
    string,
    { config?: { launchArgs?: unknown }; environment?: unknown[] }
  >;
};
export async function buildLab(
  root: string,
  commit: string,
  mcp: string,
  chosen: { instance: string; model: string },
) {
  const [{ bin, sha256 }, agent] = await Promise.all([productT3(commit), peaOf(commit, mcp)]);
  const settings = JSON.parse(
    readFileSync(join(homedir(), ".t3/userdata/settings.json"), "utf8"),
  ) as Settings;
  const gateway = settings.providerInstances?.["fleet-aperture-codex"];
  for (const folder of ["t3/userdata", "home", "codex", "workspace/.claude"])
    mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(
    join(root, "codex/config.toml"),
    REFUSED.map(
      (name) => `[mcp_servers.${name}]\nenabled = false\nurl = "http://127.0.0.1:1"\n`,
    ).join(""),
  );
  writeFileSync(
    join(root, "workspace/.claude/settings.json"),
    JSON.stringify({ deniedMcpServers: REFUSED.map((serverName) => ({ serverName })) }),
  );
  writeFileSync(join(root, "lab.json"), JSON.stringify({ agent, mcp }));
  const base = join(root, "t3");
  const t3 = (...argv: string[]) => run(process.execPath, bin, ...argv);
  const added = t3(
    ..."project add --title pea --base-dir".split(" "),
    base,
    join(root, "workspace"),
  );
  const project = /project ([0-9a-f-]{36})/.exec(added)?.[1];
  if (!project) throw Error(`t3 project add said: ${added}`);
  const variable = (name: string, value: string) => ({ name, value, sensitive: false });
  mkdirSync(join(root, "home/.cache"));
  symlinkSync(join(homedir(), ".cache/ms-playwright"), join(root, "home/.cache/ms-playwright"));
  const tools = join(root, "bin");
  mkdirSync(tools);
  run("git", "diff", "--quiet", commit, "HEAD", "--", "ts/apps/pea", "ts/packages/browser");
  writeFileSync(
    join(tools, "pea"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dirname, "../../../apps/pea/src/main.ts")}" "$@"\n`,
    { mode: 0o755 },
  );
  const path = `${tools}:${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  const providerInstances = {
    sol: {
      driver: "codex",
      displayName: "Sol",
      enabled: true,
      config: {
        homePath: join(root, "codex"),
        binaryPath: run("mise", "which", "codex"),
        launchArgs: gateway?.config?.launchArgs,
        customModels: [MODELS.sol.model],
      },
      environment: [
        ...(gateway?.environment ?? []),
        variable("HOME", join(root, "home")),
        variable("PATH", path),
      ],
    },
    sonnet: {
      driver: "claudeAgent",
      displayName: "Sonnet",
      enabled: true,
      config: { launchArgs: "--setting-sources project" },
      environment: [
        variable("ENABLE_CLAUDEAI_MCP_SERVERS", "false"),
        variable("PATH", `${tools}:${process.env.PATH}`),
      ],
    },
  };
  const defaultModelSelection = { instanceId: chosen.instance, model: chosen.model, options: [] };
  writeFileSync(
    join(base, "userdata/settings.json"),
    JSON.stringify({
      providerInstances,
      projectSettingsOverrides: { [project]: { defaultModelSelection } },
    }),
    { mode: 0o600 },
  );
  return {
    base,
    bin,
    t3,
    runtime: sha256,
    instructions: agent.instructions,
    environment: {
      T3CODE_PLUGIN_ENTRY: join(import.meta.dirname, "pea-lab-plugin.mjs"),
      PEA_LAB: join(root, "lab.json"),
    },
  };
}
