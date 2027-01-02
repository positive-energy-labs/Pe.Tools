import { define } from "gunshi";
import { shareCodeSchema, shareConnectLines, shareStatusSchema } from "@pe/host-contracts/share";
import { readFileSync } from "node:fs";
import { processToolHost, type McpTool } from "../shared/tool.ts";
import { find, run, look, request } from "./tools.ts";
export interface PeaCliCommandOptions {
  hostBaseUrl?: string;
}

const toKebabName = (name: string) =>
  name.replace(/[A-Z]/g, (match, offset: number) => (offset > 0 ? "-" : "") + match.toLowerCase());

const commandPositionals = (ctx: {
  readonly positionals: readonly string[];
  readonly commandPath?: readonly string[];
  readonly rest?: readonly string[];
}) => {
  const path = ctx.commandPath ?? [];
  const matched = path.every((segment, i) => ctx.positionals[i] === segment);
  return [...(matched ? ctx.positionals.slice(path.length) : ctx.positionals), ...(ctx.rest ?? [])];
};

interface CliTokenLike {
  readonly kind: string;
  readonly name?: string;
  readonly rawName?: string;
  readonly value?: string;
  readonly inlineValue?: boolean;
}

interface CliOptionContextLike {
  readonly name?: string;
  readonly commandPath?: readonly string[];
  readonly toKebab?: boolean;
  readonly args?: Record<
    string,
    {
      readonly type?: string;
      readonly short?: string;
      readonly toKebab?: boolean;
      readonly negatable?: boolean;
    }
  >;
  readonly tokens?: readonly CliTokenLike[];
}

export function assertKnownCliOptions(ctx: CliOptionContextLike): void {
  const tokens = ctx.tokens;
  if (!Array.isArray(tokens) || tokens.length === 0) return;
  const declared = ctx.args ?? {};
  const longNames = new Set<string>();
  const booleanLongNames = new Set<string>();
  const shortNames = new Set<string>();
  for (const [rawArg, schema] of Object.entries(declared)) {
    const longName = ctx.toKebab || schema?.toKebab ? toKebabName(rawArg) : rawArg;
    longNames.add(longName);
    if (schema?.type === "boolean") {
      booleanLongNames.add(longName);
      if (schema.negatable) {
        longNames.add(`no-${longName}`);
        booleanLongNames.add(`no-${longName}`);
      }
    }
    if (schema?.short) shortNames.add(schema.short);
  }
  const commandLabel = ctx.commandPath?.length ? ctx.commandPath.join(" ") : (ctx.name ?? "pea");
  for (const token of tokens) {
    if (token.kind === "option-terminator") break;
    if (token.kind !== "option" || !token.rawName || !token.name) continue;
    if (token.rawName.startsWith("--")) {
      if (!longNames.has(token.name))
        throw new Error(`Unknown option '${token.rawName}' for '${commandLabel}'.`);
      if (booleanLongNames.has(token.name) && token.inlineValue)
        throw new Error(
          `Boolean option '${token.rawName}' does not accept an inline value ('=${token.value ?? ""}').`,
        );
    } else if (token.rawName.startsWith("-")) {
      if (!shortNames.has(token.name))
        throw new Error(`Unknown option '${token.rawName}' for '${commandLabel}'.`);
    }
  }
}

export class PeaCliCommands {
  private readonly options: PeaCliCommandOptions;
  constructor(options: PeaCliCommandOptions = {}) {
    this.options = options;
  }

  commands() {
    const host = () => processToolHost(this.options.hostBaseUrl);
    const print = (value: unknown) => {
      console.log(JSON.stringify(value));
      if (value && typeof value === "object" && "isError" in value && value.isError)
        process.exitCode = 1;
    };
    const invoke = async (tool: McpTool, input: unknown) =>
      print(
        await tool.execute(tool.inputSchema.parse(input), {
          host: host(),
        }),
      );
    const string = { type: "string" } as const;
    const number = { type: "number" } as const;
    const bool = { type: "boolean" } as const;
    return {
      find: define({
        name: "find",
        description: find.description,
        toKebab: true,
        args: { query: string, card: string, source: string, revitDocs: string },
        run: async (ctx) => {
          const positionals = commandPositionals(ctx);
          const { query, card, source, revitDocs } = ctx.values;
          await invoke(
            find,
            defined({
              query: query ?? (positionals.join(" ") || undefined),
              card,
              source,
              revitDocs: revitDocs ? JSON.parse(revitDocs) : undefined,
            }),
          );
        },
      }),
      run: define({
        name: "run",
        description: run.description,
        toKebab: true,
        args: {
          source: string,
          member: string,
          language: string,
          mode: string,
          input: string,
          allowIrreversible: bool,
          expectedFence: string,
          optIn: string,
          documentKey: string,
          sessionId: string,
          timeoutMs: number,
        },
        run: async (ctx) => {
          const positionals = commandPositionals(ctx);
          const { values } = ctx;
          const file = positionals[0];
          if (positionals.length > 1 || (file && values.source))
            throw Error("Choose one file or --source");
          const {
            source,
            member,
            language,
            mode,
            input,
            allowIrreversible,
            optIn,
            documentKey,
            sessionId,
            timeoutMs,
          } = values;
          await invoke(
            run,
            defined({
              source: file ? readFileSync(file === "-" ? 0 : file, "utf8") : source,
              member,
              language: language ?? (file?.endsWith(".cs") ? "cs" : undefined),
              mode,
              input: input ? JSON.parse(input) : undefined,
              allowIrreversible,
              expectedFence: values.expectedFence ? JSON.parse(values.expectedFence) : undefined,
              optIn: optIn?.split(","),
              documentKey,
              sessionId,
              timeoutMs,
            }),
          );
        },
      }),
      look: define({
        name: "look",
        description: look.description,
        toKebab: true,
        args: {
          kind: string,
          path: string,
          url: string,
          documentKey: string,
          viewName: string,
          viewId: number,
          sessionId: string,
          modelBounds: string,
          width: number,
          height: number,
          fullPage: bool,
          title: string,
          page: number,
          dpi: number,
          pid: number,
          hwndHex: string,
          processName: string,
          preferWgc: bool,
          runId: string,
          revision: string,
          sourceLabel: string,
          spillId: string,
          offset: number,
          limit: number,
          match: string,
        },
        run: async ({ values }) =>
          await invoke(
            look,
            defined(
              Object.fromEntries(
                Object.keys(look.inputSchema.shape).map((key) => [
                  key,
                  key === "modelBounds" && values.modelBounds
                    ? JSON.parse(values.modelBounds)
                    : Reflect.get(values, key),
                ]),
              ),
            ),
          ),
      }),
      cancel: define({
        name: "cancel",
        description: "Cancel a Host run by ID.",
        run: async (ctx) => {
          const positionals = commandPositionals(ctx);
          if (positionals.length !== 1) throw Error("pea cancel <runId>");
          const result = await request(
            host(),
            "/runs/" + encodeURIComponent(positionals[0]!) + "/cancel",
            {},
          );
          print(result.isError ? result : result.body);
        },
      }),
      share: define({
        name: "share",
        description:
          "Let your other Tailscale devices drive Revit here. `pea share on`, `off`, or `code` for someone else. No argument shows who can connect.",
        args: { readOnly: { ...bool, description: "Limit the new code to reading." } },
        toKebab: true,
        run: async (ctx) => {
          const [action, ...extra] = commandPositionals(ctx);
          if (extra.length || (action && !["on", "off", "code"].includes(action)))
            throw Error("pea share [on|off|code]");
          if (action === "code") {
            const access = ctx.values.readOnly ? "read-only" : "full-access";
            const made = await request(host(), "/pe/share/code", { access });
            return print(made.isError ? made : shareCodeSchema.parse(made.body));
          }
          const result = action
            ? await request(host(), "/pe/share", { enabled: action === "on" }, "PUT")
            : await request(host(), "/pe/share");
          if (result.isError) return print(result);
          const status = shareStatusSchema.parse(result.body);
          print({
            ...status,
            connect: status.mcpUrl ? shareConnectLines(status.mcpUrl) : [],
          });
          if (action && (status.problem || (action === "on" && !status.live))) process.exitCode = 1;
        },
      }),
    };
  }
}
function defined(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
}
