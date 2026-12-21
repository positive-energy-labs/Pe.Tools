import {
  capabilityKindSchema,
  capabilityNeedsSchema,
  capabilityOpensPlace,
  doCapabilityKindOf,
  findCapabilities,
} from "@pe/host-contracts/agent";
import { HostLogTarget, type HostOpResponse } from "@pe/host-contracts/operation-types";
import { createPeClient, isPeRouteId } from "@pe/product-catalog/catalog";
import { contextFetch } from "@pe/runtime/context";
import { cli, define } from "gunshi";
import { readFileSync } from "node:fs";
import { mentionOf } from "./mention.ts";

import type { PodList } from "@pe/host-contracts/operation-types";
import { ActionResultError } from "@pe/product-catalog/client/actions";
import { asOptionalString, firstNonBlank } from "@pe/product-catalog/client/cli-values";
import { resolveHostBaseUrl, resolveWorkspaceKey } from "@pe/product-catalog/node/host-config";
import { HostRpcCaller } from "../shared/host-rpc-caller.ts";
import {
  ScriptingTools,
  assertPendingDoMatch,
  cliDo,
  doTarget,
  parseScriptDoInput,
  readCliStdin,
  readPlaceOpening,
  resolveCliScriptContent,
  scriptClientTimeoutMs,
  unwrapDoOutcome,
} from "../shared/scripting.ts";
import { readCatalog } from "./capability-tools.ts";

export interface PeaCliCommandOptions {
  hostBaseUrl?: string;
  workspaceKey?: string;
  timeoutMs?: number;
}

const readFileMissingOk = (path: string) => {
  try {
    return readFileSync(path, "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};
const pendingConflict = (id: string | undefined) =>
  Error(`Action '${id}' has an unacknowledged immutable request`);

const toKebabName = (name: string) =>
  name.replace(/[A-Z]/g, (match, offset: number) => (offset > 0 ? "-" : "") + match.toLowerCase());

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

/** Reject undeclared flags and invalid inline boolean values before any CLI command runs or dispatches. */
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
        throw new Error(
          `Unknown option '${token.rawName}' for '${commandLabel}'. Scripts own their Revit transactions natively; use --rollback to preview changes.`,
        );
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
  constructor(private readonly options: PeaCliCommandOptions = {}) {}

  commands() {
    return {
      find: this.findCommand(),
      host: this.hostCommand(),
      script: this.scriptCommand(),
    };
  }

  /** Parse and execute argv through gunshi with the same strict option guard used by `pea`. */
  async runArgv(args: readonly string[]): Promise<void> {
    await cli([...args], define({ name: "pea", toKebab: true, run: () => {} }), {
      name: "pea",
      version: "0.1.0",
      subCommands: this.commands(),
      fallbackToEntry: true,
      onBeforeCommand: assertKnownCliOptions,
      renderHeader: null,
    });
  }

  hostCommand() {
    return define({
      name: "host",
      description: "Inspect host status, logs, and generated operation contracts.",
      examples: [
        "pea host status",
        "pea host logs --target revit --tail 50",
        "pea host call --key revit.context.summary --request {} --document-key <key>",
      ].join("\n"),
      subCommands: {
        status: this.hostStatusCommand(),
        logs: this.hostLogsCommand(),
        call: this.hostOperationCallCommand(),
      },
      run: () => {
        console.log("Run `pea host --help` to list host commands.");
      },
    });
  }

  scriptCommand() {
    return define({
      name: "script",
      description: "Bootstrap a scripting workspace, list Pods, and run or cancel Revit scripts.",
      examples: [
        "pea script bootstrap",
        "pea script list",
        "pea script execute --source-path src\\SampleScript.cs",
        "pea script cancel --request-id <id>",
      ].join("\n"),
      subCommands: {
        bootstrap: this.scriptBootstrapCommand(),
        list: this.scriptPodListCommand(),
        execute: this.scriptExecuteCommand(),
        cancel: this.scriptCancelCommand(),
      },
      run: () => {
        console.log("Run `pea script --help` to list script commands.");
      },
    });
  }

  private hostStatusCommand() {
    return define({
      name: "status",
      description: "Print host and Revit session status.",
      args: {
        host: commonArgs.host,
        bridgeSessionId: commonArgs.bridgeSessionId,
        json: {
          type: "boolean",
          description: "Print the host and session inventory as JSON.",
          default: false,
        },
      },
      run: async ({ values }) => {
        const topology = await this.createHostRpcCaller({ host: values.host }).call(
          "host.topology",
        );
        const selected = values.bridgeSessionId;
        const sessions = selected
          ? topology.sessions.filter(({ sessionId }) => sessionId === selected)
          : topology.sessions;
        if (selected && !sessions.length) throw Error(`Revit session ${selected} is not connected`);
        const status = { ...topology, sessions };
        if (values.json) console.log(JSON.stringify(status));
        else writeHostStatus(status);
      },
    });
  }

  private hostLogsCommand() {
    return define({
      name: "logs",
      description: "Print host/Revit log tails.",
      args: {
        host: commonArgs.host,
        target: {
          type: "string",
          description: "Log target: host, revit, or all.",
          default: "all",
        },
        tail: {
          type: "number",
          description: "Number of lines to print per log file.",
          default: 200,
        },
      },
      examples: ["pea host logs", "pea host logs --target revit --tail 50"].join("\n"),
      run: async (ctx) => {
        const logs = await this.createHostRpcCaller(ctx.values).call("logs.tail", {
          target: parseLogTarget(ctx.values.target),
          tailLineCount: ctx.values.tail,
        });
        writeLogs(logs);
      },
    });
  }

  findCommand() {
    return define({
      name: "find",
      description:
        "Find in the one capability catalog (ops, route documents, pods, skills, open and recent documents) — the same rows and ranking pe_find gives Pea. --mention prints the pointer Pea gets when the user @-mentions a row.",
      args: {
        host: commonArgs.host,
        bridgeSessionId: {
          type: "string",
          description:
            "Revit session whose operations to include; without it only host operations, pods, skills, and open and recent documents are searched.",
        },
        kind: {
          type: "string",
          description:
            "Optional kind filter: op, route-doc, route-command, script, page, skill, member, document, or recent.",
        },
        needs: {
          type: "string",
          description:
            "Optional needs filter: nothing, document, project-document, family-document, or session.",
        },
        limit: { type: "number", description: "Maximum rows to print.", default: 8 },
        mention: {
          type: "string",
          description:
            "Print the mention (key, kind, title, facts, takenAt) of this row key as JSON.",
        },
        json: { type: "boolean", description: "Print the matched rows as JSON.", default: false },
      },
      toKebab: true,
      examples: [
        "pea find schedules",
        "pea find --kind document",
        "pea find --kind recent belmont",
        "pea find riser --json",
        "pea find --mention doc:<document key>",
      ].join("\n"),
      run: async (ctx) => {
        // The URL is disclosed BEFORE the fetch (on stderr, so --json stays one object): a bare
        // `fetch failed` with no URL was the 2026-08-19/20 dead end.
        const hostBaseUrl = resolveHostBaseUrl(
          asOptionalString(ctx.values.host) ?? this.options.hostBaseUrl,
        );
        console.error(`host ${hostBaseUrl}`);
        const catalog = await readCatalog(hostBaseUrl, {
          bridgeSessionId: asOptionalString(ctx.values.bridgeSessionId),
        });
        if ("isError" in catalog) throw new Error(catalog.content);
        for (const diagnostic of catalog.diagnostics)
          console.error(`${diagnostic.code}: ${diagnostic.message}`);
        const key = firstNonBlank(ctx.values.mention);
        if (key) {
          const row = catalog.capabilities.find((candidate) => candidate.key === key);
          if (!row) throw new Error(`No row '${key}' in the catalog. Find keys with \`pea find\`.`);
          console.log(JSON.stringify(mentionOf(row, catalog), null, 2));
          return;
        }
        // Same filter as pe_find: a human-only row is the person's press, never offered.
        const rows = findCapabilities(
          catalog.capabilities.filter((row) => row.principal.includes("pea")),
          {
            query: firstNonBlank(ctx.positionals.slice(ctx.commandPath.length).join(" ")),
            kind: capabilityKindSchema.optional().parse(firstNonBlank(ctx.values.kind)),
            needs: capabilityNeedsSchema.optional().parse(firstNonBlank(ctx.values.needs)),
            limit: ctx.values.limit,
          },
        );
        if (ctx.values.json) console.log(JSON.stringify(rows, null, 2));
        else for (const row of rows) console.log(`${row.key}  ${row.kind}  ${row.title}`);
      },
    });
  }

  private hostOperationCallCommand() {
    return define({
      name: "call",
      description:
        "Call a public host operation under the process caller context. Reads need no grant; anonymous writes refuse context.missing.",
      args: {
        host: commonArgs.host,
        bridgeSessionId: commonArgs.bridgeSessionId,
        documentKey: commonArgs.documentKey,
        actionId: commonArgs.actionId,
        key: {
          type: "string",
          description: "Operation key, or http:<route-id> from the declared HTTP contract.",
        },
        request: {
          type: "string",
          description: "Operation input, or {params, query, body} for a declared HTTP route.",
        },
        requestFile: {
          type: "string",
          description: "Path to a JSON request object. Cannot be combined with --request.",
        },
      },
      toKebab: true,
      run: async (ctx) => {
        assertKnownCliOptions(ctx);
        const key = firstNonBlank(ctx.values.key);
        if (!key) throw new Error("Provide --key <operation.key>.");
        const scope = this.documentScope(ctx.values);
        const actionId = asOptionalString(ctx.values.actionId);
        const routeId = key.replace(/^http:/, "");
        if (isPeRouteId(routeId) || key.startsWith("http:")) {
          const request = parseOptionalJson(ctx.values.request, ctx.values.requestFile);
          const result = await createPeClient(scope.hostBaseUrl, contextFetch).invoke(
            routeId,
            request,
          );
          if (result instanceof Response) {
            if (result.body) for await (const chunk of result.body) process.stdout.write(chunk);
          } else console.log(JSON.stringify(result, null, 2));
          return;
        }
        const doKey = doCapabilityKindOf(key) ? key : `op:${key}`;
        const isScriptKey = doCapabilityKindOf(doKey) === "script";
        const target = doTarget(scope);
        const result = await cliDo({
          hostBaseUrl: scope.hostBaseUrl,
          actionId,
          timeoutMs: this.options.timeoutMs,
          resolve: async (pending) => {
            if (pending) {
              const rawInline = firstNonBlank(ctx.values.request);
              const rawFile = firstNonBlank(ctx.values.requestFile);
              if (rawInline && rawFile)
                throw new Error("Provide either --request or --request-file, not both.");
              const rawText = rawInline ?? (rawFile ? readFileMissingOk(rawFile) : undefined);
              const parsedInput =
                rawText !== undefined
                  ? (JSON.parse(rawText) as Record<string, unknown>)
                  : undefined;
              if (isScriptKey) parseScriptDoInput(parsedInput);
              return assertPendingDoMatch(actionId, pending, {
                key: doKey,
                target,
                input: parsedInput,
                hasInput: rawText !== undefined,
              });
            }
            const rawInput = parseOptionalJson(ctx.values.request, ctx.values.requestFile) as
              | Record<string, unknown>
              | undefined;
            const input = isScriptKey ? parseScriptDoInput(rawInput) : rawInput;
            const opening = capabilityOpensPlace(doKey)
              ? await readPlaceOpening(scope.hostBaseUrl, actionId)
              : undefined;
            return {
              key: doKey,
              ...(input !== undefined && { input }),
              ...(opening && { opening }),
              ...(target && { target }),
            };
          },
        });
        console.log(JSON.stringify(result, null, 2));
      },
    });
  }

  private scriptExecuteCommand() {
    return define({
      name: "execute",
      description:
        "Execute a C# Revit script through the host from inline content, stdin, a file, or a declared pod entrypoint. Scripts own their transactions natively; pass --rollback to preview changes to the target document only.",
      args: {
        ...commonArgs,
        file: { type: "string", description: "Read inline script content from a local file." },
        stdin: {
          type: "boolean",
          description: "Read inline script content from stdin.",
          default: false,
        },
        scriptContent: { type: "string", description: "Inline script content." },
        sourcePath: {
          type: "string",
          description: "Workspace-relative pod entrypoint path to execute (declared in pod.json).",
        },
        sourceName: {
          type: "string",
          description: "Synthetic source filename used for diagnostics.",
        },
        rollback: {
          type: "boolean",
          description: "Preview changes to the target document only and roll them back.",
        },
        timeoutSeconds: {
          type: "number",
          description: "Cooperative execution timeout in seconds (host default 600).",
        },
        json: {
          type: "boolean",
          description:
            "Print the whole result (status, executionId, output, data, diagnostics) as one JSON object on stdout.",
          default: false,
        },
      },
      toKebab: true,
      examples: [
        "pea script execute --file scratch\\Probe.cs",
        "pea script execute --file scratch\\Probe.cs --json",
        "pea script execute --source-path src\\SampleScript.cs",
        "pea script execute --source-path src\\Fix.cs --rollback --document-key <key>",
        "Get-Content .\\Probe.cs | pea script execute --stdin --source-name Probe.cs",
      ].join("\n"),
      run: async (ctx) => {
        assertKnownCliOptions(ctx);
        try {
          const sourcePath = firstNonBlank(ctx.values.sourcePath);
          const sourceName = firstNonBlank(ctx.values.sourceName);
          const rollback = ctx.values.rollback === true ? true : undefined;
          const timeoutSeconds =
            typeof ctx.values.timeoutSeconds === "number" &&
            Number.isFinite(ctx.values.timeoutSeconds)
              ? ctx.values.timeoutSeconds
              : undefined;
          const actionId = asOptionalString(ctx.values.actionId);
          const scope = this.documentScope(ctx.values);
          const target = doTarget(scope);
          const outcome = await cliDo({
            hostBaseUrl: scope.hostBaseUrl,
            actionId,
            timeoutMs: this.options.timeoutMs ?? scriptClientTimeoutMs(timeoutSeconds),
            resolve: async (pending) => {
              if (pending) {
                assertPendingDoMatch(actionId, pending, { key: "op:scripting.execute", target });
                const stored = (pending.input ?? {}) as Record<string, unknown>;
                const inline = firstNonBlank(ctx.values.scriptContent);
                const file = firstNonBlank(ctx.values.file);
                if ([inline, file, ctx.values.stdin === true].filter(Boolean).length > 1)
                  throw Error("Provide only one of --script-content, --file, or --stdin.");
                const scriptContent =
                  inline ??
                  (file
                    ? readFileMissingOk(file)
                    : ctx.values.stdin === true
                      ? (await readCliStdin()) || undefined
                      : undefined);
                const want: Record<string, unknown> = {
                  sourcePath,
                  workspaceKey: ctx.explicit.workspace ? ctx.values.workspace : undefined,
                  sourceName,
                  rollback,
                  timeoutSeconds,
                  scriptContent,
                };
                if (Object.entries(want).some(([k, v]) => v !== undefined && stored[k] !== v))
                  throw pendingConflict(actionId);
                return pending;
              }
              const scriptContent = await resolveCliScriptContent(ctx.values);
              if (!scriptContent && !sourcePath)
                throw Error("Provide --file, --stdin, --script-content, or --source-path.");
              if (scriptContent && sourcePath)
                throw Error(
                  "Provide inline content (--file/--stdin/--script-content) or --source-path, not both.",
                );
              return {
                key: "op:scripting.execute",
                input: {
                  workspaceKey:
                    ctx.values.workspace ?? resolveWorkspaceKey(this.options.workspaceKey),
                  ...(scriptContent && { scriptContent }),
                  ...(sourcePath && { sourcePath }),
                  ...(sourceName && { sourceName }),
                  ...(rollback !== undefined && { rollback }),
                  ...(timeoutSeconds !== undefined && { timeoutSeconds }),
                },
                ...(target && { target }),
              };
            },
          });
          const result = unwrapDoOutcome(
            "op:scripting.execute",
            outcome,
          ) as HostOpResponse<"scripting.execute">;
          if (result.status !== "Succeeded") process.exitCode = 1;
          if (ctx.values.json) process.stdout.write(`${JSON.stringify(result)}\n`);
          else writeScriptExecution(result);
        } catch (error) {
          if (!ctx.values.json) throw error;
          process.exitCode = 1;
          const a = error instanceof ActionResultError ? error.action : undefined;
          process.stdout.write(
            `${JSON.stringify({
              error: error instanceof Error ? error.message : String(error),
              ...(a && {
                actionId: a.id,
                state: a.state,
                ...("status" in a && { status: a.status }),
                ...("evidence" in a &&
                  a.evidence && {
                    evidence: { result: scriptFailureDiagnostics(a.evidence.result) },
                  }),
                ...("acceptance" in a && { acceptance: a.acceptance }),
              }),
              ...(error instanceof Error && "refusal" in error && { refusal: error.refusal }),
            })}\n`,
          );
        }
      },
    });
  }

  private scriptCancelCommand() {
    return define({
      name: "cancel",
      description:
        "Signal cooperative cancellation to one in-flight bridge request, named by its requestId. The operation stops at its next ct / ThrowIfCancelled checkpoint.",
      args: {
        host: commonArgs.host,
        bridgeSessionId: commonArgs.bridgeSessionId,
        actionId: commonArgs.actionId,
        requestId: {
          type: "string",
          description: "The requestId the in-flight operation was sent under.",
        },
      },
      toKebab: true,
      run: async (ctx) => {
        const requestId = firstNonBlank(ctx.values.requestId);
        if (requestId == null) throw new Error("--request-id is required.");
        const result = await this.createScriptingTools(ctx.values).cancel({ requestId });
        console.log(`cancelled ${result.cancelled}`);
        console.log(`request   ${result.requestId}`);
        console.log(result.message);
      },
    });
  }

  private scriptPodListCommand() {
    return define({
      name: "list",
      description:
        "List installed pods with their entrypoints. Pods with manifest or entrypoint problems appear with diagnostics explaining what to fix.",
      args: {
        host: commonArgs.host,
        bridgeSessionId: commonArgs.bridgeSessionId,
        actionId: commonArgs.actionId,
      },
      toKebab: true,
      run: async (ctx) => {
        const result = await this.createScriptingTools(ctx.values).listPods();
        if (!("pods" in result))
          throw Error("pod.list returned identity instead of full inventory");
        writeScriptPodList(result);
      },
    });
  }

  private scriptBootstrapCommand() {
    return define({
      name: "bootstrap",
      description:
        "Create or update a Pe scripting pod workspace through the host: pod.json, project file, docs, and a sample entrypoint.",
      args: {
        host: commonArgs.host,
        bridgeSessionId: commonArgs.bridgeSessionId,
        actionId: commonArgs.actionId,
        workspace: commonArgs.workspace,
      },
      toKebab: true,
      examples: ["pea script bootstrap", "pea script bootstrap --workspace panel-audit"].join("\n"),
      run: async (ctx) => {
        const result = await this.createScriptingTools(ctx.values).bootstrap({
          workspaceKey: ctx.values.workspace,
        });
        writeScriptBootstrap(result);
      },
    });
  }

  private documentScope(values: Record<string, unknown>) {
    return {
      hostBaseUrl: resolveHostBaseUrl(asOptionalString(values.host) ?? this.options.hostBaseUrl),
      bridgeSessionId: asOptionalString(values.bridgeSessionId),
      documentKey: firstNonBlank(values.documentKey),
    };
  }

  private createScriptingTools(values: Record<string, unknown>): ScriptingTools {
    return new ScriptingTools({
      ...this.documentScope(values),
      actionId: asOptionalString(values.actionId),
      timeoutMs: this.options.timeoutMs ?? scriptClientTimeoutMs(undefined),
      workspaceKey: resolveWorkspaceKey(
        asOptionalString(values.workspace) ?? this.options.workspaceKey,
      ),
    });
  }

  private createHostRpcCaller(values: Record<string, unknown>): HostRpcCaller {
    return new HostRpcCaller({
      ...this.documentScope(values),
      requestId: asOptionalString(values.actionId),
    });
  }
}

const commonArgs = {
  actionId: {
    type: "string",
    description: "Original action ID. Reuse for receipt replay, never replace an unknown attempt.",
  },
  documentKey: {
    type: "string",
    description:
      "DocumentKey of the open document to act on, as `pea find --kind document` prints it. The only document address; the session, lifetime and fence are resolved from the live roster.",
  },
  host: {
    type: "string",
    description: "Host base URL (default: this worktree's live host service file).",
    // No eager default: resolution happens per command run, so a stopped host cannot crash
    // module load, and the URL is re-discovered fresh on every invocation.
  },
  bridgeSessionId: {
    type: "string",
    description: "Exact Revit session. Pair with --document-key to disambiguate an open document.",
  },
  workspace: {
    type: "string",
    short: "w",
    description: "Pe scripting workspace or Pod name.",
    default: resolveWorkspaceKey(),
  },
} as const;

function writeHostStatus({ host, sessions }: HostOpResponse<"host.topology">) {
  console.log(
    `host      ${host.runtimeIdentity}\nbridge    ${host.bridgeIsConnected ? "connected" : "disconnected"}`,
  );
  if (!sessions.length) console.log("session   none");
  for (const s of sessions) {
    console.log(
      `session   ${s.sessionId}\nrevit     ${s.revitVersion ?? "unknown"}\ndocuments ${s.openDocumentCount}`,
    );
    if (s.activeDocumentTitle) console.log(`active    ${s.activeDocumentTitle}`);
  }
}

function writeLogs(logs: HostOpResponse<"logs.tail">) {
  for (const f of logs.files) {
    console.log(`== ${f.label} ==\n${f.filePath}`);
    if (f.lines.length) console.log(f.lines.join("\n"));
  }
}

function writeScriptExecution(r: HostOpResponse<"scripting.execute">) {
  console.log(`status    ${r.status}\nexecution ${r.executionId}\nrevit     ${r.revitVersion}`);
  if (r.containerTypeName) console.log(`container ${r.containerTypeName}`);
  if (r.output) console.log(r.output.trimEnd());
  if (r.data !== undefined && r.data !== null)
    console.log(`data      ${JSON.stringify(r.data, null, 2)}`);
  for (const d of r.diagnostics ?? []) console.error(`${d.severity} ${d.stage}: ${d.message}`);
}

function writeScriptBootstrap(r: HostOpResponse<"scripting.workspace.bootstrap">) {
  console.log(
    `workspace key ${r.workspaceKey}\nproduct home ${r.productHomePath}\nworkspace    ${r.workspaceRootPath}\nproject      ${r.projectFilePath}\npod          ${r.podManifestPath}`,
  );
}

function writeScriptPodList(result: PodList) {
  for (const pod of result.pods) {
    console.log(`${pod.id}  ${pod.name} v${pod.version}  ${pod.folder}`);
    for (const e of pod.entrypoints) console.log(`  ${e.sourcePath}${e.name ? `  ${e.name}` : ""}`);
    for (const d of pod.diagnostics) console.error(`  ${d.severity} ${d.path}: ${d.message}`);
  }
  if (!result.pods.length) console.log("(no pods found — run `pea script bootstrap`)");
}

function parseLogTarget(target: unknown): HostLogTarget {
  const found = { host: HostLogTarget.Host, revit: HostLogTarget.Revit, all: HostLogTarget.All }[
    (asOptionalString(target) ?? "all").toLowerCase()
  ];
  if (found !== undefined) return found;
  throw Error("Unknown log target. Expected host, revit, or all.");
}

function parseOptionalJson(value: unknown, file: unknown): unknown {
  const text = firstNonBlank(value);
  const path = firstNonBlank(file);
  if (text && path) throw new Error("Use either --request or --request-file, not both.");
  if (!text && !path) return undefined;
  return JSON.parse(path ? readFileSync(path, "utf8") : text!);
}

/** Failure stdout is diagnostic evidence, not a source/assembly/data dump; actionId recovers the receipt. */
function scriptFailureDiagnostics(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const result = Object.fromEntries(
    Object.entries(value).filter(
      ([k]) => k === "status" || k === "executionId" || k === "diagnostics",
    ),
  );
  if (Array.isArray(result.diagnostics) && result.diagnostics.length > 64) {
    const rank = (d: unknown) =>
      ((s) => (s === "Error" ? 0 : s === "Warning" ? 1 : 2))(
        d && typeof d === "object" && "severity" in d ? d.severity : undefined,
      );
    Object.assign(result, {
      diagnosticsTotal: result.diagnostics.length,
      diagnosticsTruncated: true,
      diagnostics: [...result.diagnostics].sort((a, b) => rank(a) - rank(b)).slice(0, 64),
    });
  }
  return result;
}
