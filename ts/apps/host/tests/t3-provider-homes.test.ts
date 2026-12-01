import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, FileSystem } from "effect";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { peaAgentInstructions } from "@pe/mcps";
import {
  PE_AGENT_SHELL_VARIABLE,
  T3_CONTEXT_SECRET_VARIABLE,
  T3_PROVIDER_VARIABLE,
} from "@pe/runtime/context";
import { expect, test, vi } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { effectTest } from "./effect-test.ts";
import {
  claudeProviderPolicy,
  codexLaneArgs,
  registerT3ProviderHomes,
} from "../src/t3-provider-homes.ts";

test("Codex key lanes disable connectors and gateway routes use their own endpoint", () => {
  const gateway = "https://aperture.example.test";
  expect(codexLaneArgs({ gateway: "", credential: "subscription" })).toBe("");
  expect(codexLaneArgs({ gateway, credential: "subscription" })).toContain(`${gateway}/codex`);
  expect(codexLaneArgs({ gateway, credential: "subscription" })).not.toContain("features.apps");
  expect(codexLaneArgs({ gateway, credential: "gateway-key" })).toContain(`${gateway}/v1`);
  expect(codexLaneArgs({ gateway, credential: "gateway-key" })).toContain("features.apps=false");
  expect(codexLaneArgs({ gateway: "", credential: "firm-key" })).toContain("features.apps=false");
});

effectTest(
  "T3-owned provider homes register Pea and project the strict Claude manifest without credentials",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = mkdtempSync(join(tmpdir(), "pe provider homes "));
      const codexHome = join(dir, "codex");
      const claudeHome = join(dir, "claude");
      const options = {
        codexHome,
        claudeHome,
        hostBaseUrl: "http://127.0.0.1:4123",
        sourceRoot: dir,
      } as const;
      vi.stubEnv("OPENAI_API_KEY", "firm-openai-value");
      vi.stubEnv("ANTHROPIC_API_KEY", "firm-anthropic-value");
      vi.stubEnv(T3_CONTEXT_SECRET_VARIABLE, "t3-exchange-value");
      try {
        const claude = yield* registerT3ProviderHomes(options);
        const readHomes = Effect.all([
          fs.readFileString(join(codexHome, "config.toml")),
          fs.readFileString(join(claudeHome, "pea-mcp.json")),
          fs.readFileString(join(claudeHome, "pea-settings.json")),
          fs.readFileString(join(claudeHome, "pea-posture.txt")),
        ]);
        const files = yield* readHomes;
        const [codex, mcp, settings, claudePosture] = files;
        expect(codex!.split("\n\n")[0]).toContain(
          `\ndeveloper_instructions = ${JSON.stringify(peaAgentInstructions)}`,
        );
        expect(claudePosture).toBe(peaAgentInstructions);
        expect(claude.claudeLaunchArgs("").match(/--append-system-prompt\S*/g)).toEqual([
          "--append-system-prompt-file",
        ]);
        expect(claude.claudeLaunchArgs("")).toContain(
          `--append-system-prompt-file ${JSON.stringify(join(claudeHome, "pea-posture.txt"))}`,
        );
        expect(codex).toContain("[mcp_servers.pea]");
        expect(codex!.match(/^\[mcp_servers\..+\]$/gm)).toEqual([
          "[mcp_servers.pea]",
          "[mcp_servers.pea.env]",
        ]);
        const shellPolicy = codex!.split("[shell_environment_policy]")[1]!.split("\n[")[0]!;
        const excluded: string[] = JSON.parse(shellPolicy.match(/^exclude = (.+)$/m)![1]!);
        expect(excluded.some((glob) => matchesGlob(PE_AGENT_SHELL_VARIABLE, glob))).toBe(false);
        expect(excluded).toContain("ANTHROPIC_AUTH_TOKEN");
        expect(codex).toContain(
          `env_vars = ["${T3_CONTEXT_SECRET_VARIABLE}","${PE_AGENT_SHELL_VARIABLE}"]`,
        );
        expect(codex).toContain(`${T3_PROVIDER_VARIABLE} = "codex"`);
        expect(codex).not.toContain("model_provider");
        expect(JSON.parse(mcp!)).toMatchObject({
          mcpServers: { pea: { type: "stdio", env: { [T3_PROVIDER_VARIABLE]: "claude" } } },
        });
        expect(Object.keys(JSON.parse(mcp!).mcpServers)).toEqual(["pea"]);
        expect(JSON.parse(settings!)).toEqual({
          ...claudeProviderPolicy.settings,
          env: claudeProviderPolicy.env,
        });
        expect(claude.claudeLaunchArgs("")).toContain(
          `--strict-mcp-config --mcp-config ${JSON.stringify(join(claudeHome, "pea-mcp.json"))}`,
        );
        expect(claude.claudeLaunchArgs("")).toContain(
          `--tools ${claudeProviderPolicy.tools.join(",")}`,
        );
        expect(files.join("\n") + claude.claudeLaunchArgs("")).not.toMatch(
          /firm-openai-value|firm-anthropic-value|t3-exchange-value/,
        );
        expect(files.join("\n")).not.toContain(HOST_CONTEXT_VARIABLE);
        const gateway = "https://aperture.example.test";
        expect(claude.claudeLaunchArgs(gateway)).toContain(`${gateway}/v1/mcp`);
        expect(claude.claudeLaunchArgs("")).not.toContain(gateway);
        expect(yield* readHomes).toEqual(files);
        yield* fs.writeFileString(join(codexHome, "config.toml"), "# personal config\n");
        expect(yield* Effect.result(registerT3ProviderHomes(options))).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "ProviderHomeOccupied" },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    }).pipe(Effect.provide(NodeFileSystem.layer)),
);
