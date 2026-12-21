import { cli, define, plugin } from "gunshi";
import { renderHeader, renderUsage } from "gunshi/renderer";
import {
  PeaCliCommands,
  PE_AGENT_SHELL_VARIABLE,
  assertKnownCliOptions,
  startPeaMcp,
} from "@pe/mcps";
import {
  adoptTerminalContext,
  discoverHostBaseUrl,
  resolveWorkspaceKey,
  verifyMcpHost,
} from "@pe/product-catalog/node/host-config";

export async function runPeaMain(args = process.argv.slice(2)): Promise<void> {
  if (args[0] === "browser") {
    if (process.env[PE_AGENT_SHELL_VARIABLE] !== undefined)
      throw Error("A T3 shell cannot start pea browser. Use Pea's MCP tools.");
    await (await import("@pe/browser/cli")).runBrowserCli(args.slice(1), "pea browser");
    return;
  }
  // `pea mcp` serves an MCP client, never the owner: it keeps only a context it was spawned with.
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
    // JSON and MCP stdout are protocol streams.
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

/** stderr, never stdout (stdout is the MCP protocol stream); exits before anything is served. */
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
