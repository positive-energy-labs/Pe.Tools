import { cli, define, plugin } from "gunshi";
import { renderHeader, renderUsage } from "gunshi/renderer";
import { podNodeArgs } from "@pe/host-contracts/node/service-identity";
import { spawnSync } from "node:child_process";
import { PeaCliCommands, assertKnownCliOptions, startPeaMcp } from "@pe/mcps";
import {
  adoptTerminalContext,
  discoverHostBaseUrl,
  resolveWorkspaceKey,
  verifyMcpHost,
} from "@pe/product-catalog/node/host-config";

export async function runPeaMain(args = process.argv.slice(2)): Promise<void> {
  if (args[0] === "browser") {
    await (await import("@pe/browser/cli")).runBrowserCli(args.slice(1), "pea browser");
    return;
  }
  if (args[0] === "run") {
    if (!args[1]) throw Error("pea run <file.ts> [arguments]: runs a Pod TypeScript file.");
    const { status } = spawnSync(process.execPath, [...podNodeArgs(args[1]), ...args.slice(2)], {
      stdio: "inherit",
      windowsHide: true,
    });
    process.exitCode = status ?? 1;
    return;
  }
  if (args[0] !== "mcp") await adoptTerminalContext();

  await cli(args, createPeaCliCommand(), {
    name: "pea",
    version: "0.1.0",
    description: "Pea product/operator CLI.",
    subCommands: createPeaCliSubCommands(),
    fallbackToEntry: true,
    plugins: [
      plugin({
        id: "pea:json",
        setup: (ctx) =>
          ctx.addGlobalOption("json", {
            type: "boolean",
            description: "Omit the CLI header for JSON output.",
          }),
      }),
    ],
    onBeforeCommand: assertKnownCliOptions,
    renderHeader: async (ctx) => (ctx.values.json || ctx.name === "mcp" ? "" : renderHeader(ctx)),
  });
}

export function createPeaCliCommand() {
  return define({
    name: "pea",
    description: "Pea product/operator CLI.",
    toKebab: true,
    examples: [
      "pea",
      "pea host status",
      "pea browser guide",
      "pea mcp --host http://127.0.0.1:<port>",
      "pea run jobs\\calendar.ts",
      "pea script bootstrap",
      "pea script execute --source-path src\\SampleScript.cs",
    ].join("\n"),
    run: async (ctx) => {
      console.log(await renderUsage(ctx));
      console.log(`host      ${discoverHostBaseUrl() ?? "(not running — vp run @pe/host#dev)"}`);
      console.log(`workspace ${resolveWorkspaceKey()}`);
    },
  });
}

export function createPeaCliSubCommands() {
  return {
    browser: define({
      name: "browser",
      description: "Operate a browser through CDP. Run pea browser guide for the workflow.",
    }),
    ...new PeaCliCommands().commands(),
    mcp: define({
      name: "mcp",
      description: "Serve Pea's tools over local stdio for an MCP client on this machine.",
      args: {
        host: { type: "string", description: "The host URL this MCP server serves." },
      },
      run: async (ctx) => {
        await startPeaMcp(verifiedMcpHost(ctx.values.host));
      },
    }),
  };
}

function verifiedMcpHost(value: string | undefined): string {
  try {
    return verifyMcpHost(value);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

export function getPeaCliCommandNames(): string[] {
  return Object.keys(createPeaCliSubCommands());
}
