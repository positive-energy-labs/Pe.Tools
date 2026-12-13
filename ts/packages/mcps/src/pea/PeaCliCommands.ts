import { contextFetch } from "@pe/runtime/context";
import { isPeRouteId, createPeClient } from "@pe/product-catalog/catalog";
import { define } from "gunshi";
import { readFileSync } from "node:fs";
import { HostLogTarget, type HostOpResponse } from "@pe/host-contracts/operation-types";
import {
  canonicalRouteInput,
  capabilityKindSchema,
  capabilityOpensPlace,
  doCapabilityKindOf,
  capabilityNeedsSchema,
  findCapabilities,
  mentionOf,
} from "@pe/host-contracts/agent";
import { ActionResultError } from "@pe/product-catalog/client/actions";
import { HostRpcCaller } from "@pe/product-catalog/node/host-rpc-caller";
import type { PodList } from "@pe/host-contracts/operation-types";
import { readCatalog } from "./capability-tools.ts";
import {
  ScriptingTools,
  cliDo,
  doTarget,
  parseCliPermissionMode,
  readCliStdin,
  readPlaceOpening,
  resolveCliScriptContent,
  samePendingTarget,
  scriptClientTimeoutMs,
  unwrapDoOutcome,
} from "../shared/scripting.ts";
import { resolveHostBaseUrl, resolveWorkspaceKey } from "@pe/product-catalog/node/host-config";
import { asOptionalString, firstNonBlank } from "@pe/product-catalog/client/cli-values";

export interface PeaCliCommandOptions {
  hostBaseUrl?: string;
  workspaceKey?: string;
  timeoutMs?: number;
}

const readFileMissingOk = (path: string) => {
  try {
    return readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};
const pendingConflict = (id: string | undefined) =>
  Error(`Action '${id}' has an unacknowledged immutable request`);

export class PeaCliCommands {
  constructor(private readonly options: PeaCliCommandOptions = {}) {}

  commands() {
    return {
      find: this.findCommand(),
      host: this.hostCommand(),
      script: this.scriptCommand(),
    };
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
        mode: { type: "string", description: "Script mode: safe or full." },
      },
      toKebab: true,
      run: async (ctx) => {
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
        const target = doTarget(scope);
        const mode = asOptionalString(ctx.values.mode) as "safe" | "full" | undefined;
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
              if (
                pending.key !== doKey ||
                (mode && pending.mode !== mode) ||
                !samePendingTarget(target, pending.target) ||
                (rawText !== undefined &&
                  canonicalRouteInput(JSON.parse(rawText)) !==
                    canonicalRouteInput(pending.input ?? {}))
              )
                throw pendingConflict(actionId);
              return pending;
            }
            const input = parseOptionalJson(ctx.values.request, ctx.values.requestFile) as
              | Record<string, unknown>
              | undefined;
            const opening = capabilityOpensPlace(doKey)
              ? await readPlaceOpening(scope.hostBaseUrl, actionId)
              : undefined;
            return {
              key: doKey,
              ...(input !== undefined && { input }),
              ...(mode && { mode }),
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
        "Execute a C# Revit script through the host from inline content, stdin, a file, or a declared pod entrypoint. ReadOnly by default: document changes are rolled back and discarded.",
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
        permissionMode: {
          type: "string",
          description:
            "Script permission mode: ReadOnly (default), WriteTransaction (document edits), or NoTransaction (for SaveAs-like APIs that reject open transactions).",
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
        "pea script execute --source-path src\\Fix.cs --permission-mode WriteTransaction --document-key <key>",
        "Get-Content .\\Probe.cs | pea script execute --stdin --source-name Probe.cs",
      ].join("\n"),
      run: async (ctx) => {
        try {
          const sourcePath = firstNonBlank(ctx.values.sourcePath);
          const sourceName = firstNonBlank(ctx.values.sourceName);
          const permissionMode = parseCliPermissionMode(ctx.values.permissionMode);
          const timeoutSeconds = asOptionalNumber(ctx.values.timeoutSeconds);
          const actionId = asOptionalString(ctx.values.actionId);
          const scope = this.documentScope(ctx.values);
          const target = doTarget(scope);
          const outcome = await cliDo({
            hostBaseUrl: scope.hostBaseUrl,
            actionId,
            timeoutMs: this.options.timeoutMs ?? scriptClientTimeoutMs(timeoutSeconds),
            resolve: async (pending) => {
              if (pending) {
                const stored = (pending.input ?? {}) as Record<string, unknown>;
                const checks: Array<[string, unknown]> = [
                  ["sourcePath", sourcePath],
                  ["workspaceKey", ctx.explicit.workspace ? ctx.values.workspace : undefined],
                  ["sourceName", sourceName],
                  ["permissionMode", permissionMode],
                  ["timeoutSeconds", timeoutSeconds],
                ];
                const inline = firstNonBlank(ctx.values.scriptContent);
                const file = firstNonBlank(ctx.values.file);
                if ([inline, file, ctx.values.stdin === true].filter(Boolean).length > 1)
                  throw new Error("Provide only one of --script-content, --file, or --stdin.");
                const explicitContent =
                  inline ??
                  (file
                    ? readFileMissingOk(file)
                    : ctx.values.stdin === true
                      ? (await readCliStdin()) || undefined
                      : undefined);
                if (
                  pending.key !== "op:scripting.execute" ||
                  !samePendingTarget(target, pending.target) ||
                  checks.some(([k, v]) => v !== undefined && stored[k] !== v) ||
                  (explicitContent !== undefined && stored.scriptContent !== explicitContent)
                )
                  throw pendingConflict(actionId);
                return pending;
              }
              const scriptContent = await resolveCliScriptContent(ctx.values);
              if (!scriptContent && !sourcePath)
                throw new Error("Provide --file, --stdin, --script-content, or --source-path.");
              if (scriptContent && sourcePath)
                throw new Error(
                  "Provide inline content (--file/--stdin/--script-content) or --source-path, not both.",
                );
              const body: Record<string, unknown> = {
                workspaceKey:
                  ctx.values.workspace ?? resolveWorkspaceKey(this.options.workspaceKey),
                ...(scriptContent && { scriptContent }),
                ...(sourcePath && { sourcePath }),
                ...(sourceName && { sourceName }),
                ...(permissionMode && { permissionMode }),
                ...(timeoutSeconds !== undefined && { timeoutSeconds }),
              };
              return { key: "op:scripting.execute", input: body, ...(target && { target }) };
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
          const action = error instanceof ActionResultError ? error.action : undefined;
          process.stdout.write(
            `${JSON.stringify({
              error: error instanceof Error ? error.message : String(error),
              ...(action
                ? {
                    actionId: action.id,
                    state: action.state,
                    ...("status" in action ? { status: action.status } : {}),
                    ...("evidence" in action && action.evidence
                      ? { evidence: { result: scriptFailureDiagnostics(action.evidence.result) } }
                      : {}),
                    ...("acceptance" in action ? { acceptance: action.acceptance } : {}),
                  }
                : {}),
              ...(error instanceof Error && "refusal" in error ? { refusal: error.refusal } : {}),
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

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function writeHostStatus({ host, sessions }: HostOpResponse<"host.topology">) {
  console.log(`host      ${host.runtimeIdentity}`);
  console.log(`bridge    ${host.bridgeIsConnected ? "connected" : "disconnected"}`);
  if (!sessions.length) console.log("session   none");
  for (const session of sessions) {
    console.log(`session   ${session.sessionId}`);
    console.log(`revit     ${session.revitVersion ?? "unknown"}`);
    console.log(`documents ${session.openDocumentCount}`);
    if (session.activeDocumentTitle) console.log(`active    ${session.activeDocumentTitle}`);
  }
}

function writeLogs(logs: HostOpResponse<"logs.tail">) {
  for (const file of logs.files) {
    console.log(`== ${file.label} ==`);
    console.log(file.filePath);
    if (file.lines.length) console.log(file.lines.join("\n"));
  }
}

function writeScriptExecution(result: HostOpResponse<"scripting.execute">) {
  console.log(`status    ${result.status}`);
  console.log(`execution ${result.executionId}`);
  console.log(`revit     ${result.revitVersion}`);
  if (result.containerTypeName) console.log(`container ${result.containerTypeName}`);
  if (result.output) console.log(result.output.trimEnd());
  if (result.data !== undefined && result.data !== null)
    console.log(`data      ${JSON.stringify(result.data, null, 2)}`);
  for (const diagnostic of result.diagnostics ?? [])
    console.error(`${diagnostic.severity} ${diagnostic.stage}: ${diagnostic.message}`);
}

function writeScriptBootstrap(result: HostOpResponse<"scripting.workspace.bootstrap">) {
  console.log(`workspace key ${result.workspaceKey}`);
  console.log(`product home ${result.productHomePath}`);
  console.log(`workspace    ${result.workspaceRootPath}`);
  console.log(`project      ${result.projectFilePath}`);
  console.log(`pod          ${result.podManifestPath}`);
}

function writeScriptPodList(result: PodList) {
  for (const pod of result.pods) {
    console.log(`${pod.id}  ${pod.name} v${pod.version}  ${pod.folder}`);
    for (const entrypoint of pod.entrypoints)
      console.log(`  ${entrypoint.sourcePath}${entrypoint.name ? `  ${entrypoint.name}` : ""}`);
    for (const diagnostic of pod.diagnostics)
      console.error(`  ${diagnostic.severity} ${diagnostic.path}: ${diagnostic.message}`);
  }
  if (!result.pods.length) console.log("(no pods found — run `pea script bootstrap`)");
}

function parseLogTarget(target: unknown): HostLogTarget {
  const map: Record<string, HostLogTarget> = {
    host: HostLogTarget.Host,
    revit: HostLogTarget.Revit,
    all: HostLogTarget.All,
  };
  const found = map[(asOptionalString(target) ?? "all").toLowerCase()];
  if (found !== undefined) return found;
  throw new Error("Unknown log target. Expected host, revit, or all.");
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
    const rank = (d: unknown) => {
      const s = d && typeof d === "object" && "severity" in d ? d.severity : undefined;
      return s === "Error" ? 0 : s === "Warning" ? 1 : 2;
    };
    result.diagnosticsTotal = result.diagnostics.length;
    result.diagnosticsTruncated = true;
    result.diagnostics = [...result.diagnostics].sort((a, b) => rank(a) - rank(b)).slice(0, 64);
  }
  return result;
}
