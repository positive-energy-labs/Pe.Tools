import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, FileSystem } from "effect";
import { HOST_CONTEXT_VARIABLE } from "@pe/host-contracts/contracts";
import { T3_CONTEXT_SECRET_VARIABLE, T3_PROVIDER_VARIABLE } from "@pe/runtime/context";
import { expect, vi } from "vite-plus/test";
import { mkdtempSync } from "../../../tests/isolated-home/storage.ts";
import { effectTest } from "./effect-test.ts";
import { harnessManifest } from "../src/harness/manifest.ts";
import { registerT3ProviderHomes } from "../src/t3-provider-homes.ts";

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
        codexAuth: "firm-key",
        hostBaseUrl: "http://127.0.0.1:4123",
        sourceRoot: dir,
      } as const;
      vi.stubEnv("OPENAI_API_KEY", "firm-openai-value");
      vi.stubEnv("ANTHROPIC_API_KEY", "firm-anthropic-value");
      vi.stubEnv(T3_CONTEXT_SECRET_VARIABLE, "t3-exchange-value");
      try {
        const claude = yield* registerT3ProviderHomes(options);
        const files = yield* Effect.all([
          fs.readFileString(join(codexHome, "config.toml")),
          fs.readFileString(join(claudeHome, "pea-mcp.json")),
          fs.readFileString(join(claudeHome, "pea-settings.json")),
        ]);
        const [codex, mcp, settings] = files;
        expect(codex).toContain("[mcp_servers.pea]");
        expect(codex).toContain(`env_vars = ["${T3_CONTEXT_SECRET_VARIABLE}"]`);
        expect(codex).toContain(`${T3_PROVIDER_VARIABLE} = "codex"`);
        expect(codex).toContain('env_key = "OPENAI_API_KEY"');
        expect(JSON.parse(mcp!)).toMatchObject({
          mcpServers: { pea: { type: "stdio", env: { [T3_PROVIDER_VARIABLE]: "claude" } } },
        });
        expect(JSON.parse(settings!)).toEqual({
          ...harnessManifest.claude.settings,
          env: harnessManifest.claude.env,
        });
        expect(claude.claudeLaunchArgs).toContain(
          `--strict-mcp-config --mcp-config ${JSON.stringify(join(claudeHome, "pea-mcp.json"))}`,
        );
        expect(claude.claudeLaunchArgs).toContain(
          `--tools ${harnessManifest.claude.tools.join(",")}`,
        );
        yield* claude.verifyClaudeInit({
          tools: ["Bash", "mcp__pea__pe_find", "mcp__t3-code__delegate_task"],
          mcp_servers: [{ name: "pea" }, { name: "t3-code" }],
        });
        expect(
          yield* Effect.result(
            claude.verifyClaudeInit({
              tools: ["AskUserQuestion"],
              mcp_servers: [{ name: "undeclared" }],
            }),
          ),
        ).toMatchObject({
          _tag: "Failure",
          failure: { message: expect.stringContaining("Undeclared tools: AskUserQuestion") },
        });
        expect(files.join("\n") + claude.claudeLaunchArgs).not.toMatch(
          /firm-openai-value|firm-anthropic-value|t3-exchange-value/,
        );
        expect(files.join("\n")).not.toContain(HOST_CONTEXT_VARIABLE);
        yield* registerT3ProviderHomes(options);
        expect(yield* fs.readFileString(join(codexHome, "config.toml"))).toBe(codex);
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
