import { contextFetch } from "@pe/runtime/context";
import { isPeRouteId, createPeClient } from "./product-catalog.generated.ts";
import {
  readCapabilityIntent,
  resolveDocumentScope,
  runCapability,
  type AdmissionContext,
} from "../shared/admission.ts";
import { define } from "gunshi";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { HostLogTarget, type HostOpResponse } from "@pe/host-contracts/operation-types";
import {
  capabilityKindSchema,
  capabilityNeedsSchema,
  findCapabilities,
  mentionOf,
} from "@pe/agent-contracts";
import { ActionResultError } from "../shared/action-client.ts";
import { HostRpcCaller } from "../shared/host-rpc-caller.js";
import type { PodList } from "@pe/host-contracts/operation-types";
import { readCatalog } from "./capability-tools.ts";
import {
  ScriptingTools,
  parseCliPermissionMode,
  resolveCliScriptContent,
  scriptClientTimeoutMs,
} from "../shared/scripting.ts";
import type { ScriptExecuteInput } from "../shared/scripting.ts";
import { resolveHostBaseUrl, resolveWorkspaceKey } from "../shared/host-config.ts";
import { asOptionalString, firstNonBlank } from "../shared/cli-values.ts";

export interface PeaCliCommandOptions {
  hostBaseUrl?: string;
  workspaceKey?: string;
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
      description:
        "Bootstrap, execute, import, and export Pe.Revit scripting workspaces and Pods through the host.",
      examples: [
        "pea script bootstrap",
        "pea script list",
        "pea script execute --source-path src\\SampleScript.cs",
        "pea script cancel --request-id <id>",
        "pea script export --pod panel-audit --output .\\panel-audit.zip",
        "pea script import --archive .\\panel-audit.zip",
      ].join("\n"),
      subCommands: {
        bootstrap: this.scriptBootstrapCommand(),
        list: this.scriptPodListCommand(),
        execute: this.scriptExecuteCommand(),
        cancel: this.scriptCancelCommand(),
        export: this.scriptPodExportCommand(),
        import: this.scriptPodImportCommand(),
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
        actionId: commonArgs.actionId,
      },
      run: async (ctx) => {
        const client = this.createHostRpcCaller(ctx.values);
        const probe = await client.call("host.status");
        const session = await client.call("bridge.sessions.summary");
        writeHostStatus(session, probe);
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
        "pea find --mention doc:<session>/<openId>",
      ].join("\n"),
      run: async (ctx) => {
        // The URL is disclosed BEFORE the fetch (on stderr, so --json stays one object): a bare
        // `fetch failed` with no URL was the 2026-08-19/20 dead end.
        const hostBaseUrl = this.resolveHostBaseUrl(ctx.values.host);
        console.error(`host ${hostBaseUrl}`);
        const catalog = await readCatalog(undefined, hostBaseUrl, {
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
        verbosity: {
          type: "string",
          description: "Output size: compact, hints, or full.",
          default: "compact",
        },
      },
      toKebab: true,
      run: async (ctx) => {
        const key = firstNonBlank(ctx.values.key)?.replace(/^op:/, "");
        if (!key) throw new Error("Provide --key <operation.key>.");
        const request = parseOptionalJson(ctx.values.request, ctx.values.requestFile);
        const context: AdmissionContext = {
          ...this.documentScope(ctx.values),
          actionId: asOptionalString(ctx.values.actionId),
        };
        const routeId = key.replace(/^http:/, "");
        if (isPeRouteId(routeId) || key.startsWith("http:")) {
          const result = await createPeClient(context.hostBaseUrl, contextFetch).invoke(
            routeId,
            request,
          );
          if (result instanceof Response) {
            if (result.body) for await (const chunk of result.body) process.stdout.write(chunk);
          } else console.log(JSON.stringify(result, null, 2));
          return;
        }
        if (context.actionId) {
          console.log(
            JSON.stringify(
              await runCapability(key, (request ?? {}) as Record<string, unknown>, context),
              null,
              2,
            ),
          );
          return;
        }
        const intent = await readCapabilityIntent(key, context);
        if (intent.door === "call" && !intent.mutates) {
          // Operation reads keep `/call`'s enriched result, so --verbosity still means something.
          // A keyed read sends the key alone; the host derives the session from its roster row.
          const result = await new HostRpcCaller({
            hostBaseUrl: context.hostBaseUrl,
            documentKey: context.documentKey,
            bridgeSessionId: context.documentKey
              ? undefined
              : (intent.session ?? context.bridgeSessionId),
          }).callOperation(key, request, parseOperationVerbosity(ctx.values.verbosity));
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const result = await runCapability(
          key,
          (request ?? {}) as Record<string, unknown>,
          context,
          intent,
        );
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
          const scriptContent = await resolveCliScriptContent(ctx.values);
          const sourcePath = firstNonBlank(ctx.values.sourcePath);
          if (!scriptContent && !sourcePath)
            throw new Error("Provide --file, --stdin, --script-content, or --source-path.");
          if (scriptContent && sourcePath)
            throw new Error(
              "Provide inline content (--file/--stdin/--script-content) or --source-path, not both.",
            );

          const timeoutSeconds = asOptionalNumber(ctx.values.timeoutSeconds);
          // TODO: Manual D drive-7 verdict F: without --json, "Target document lifetime or kind differs from the command contract"; "The same call with --json succeeds." Prove the target-selection difference.
          const result = await this.createScriptingTools(ctx.values, timeoutSeconds).execute({
            scriptContent,
            sourcePath,
            workspaceKey: ctx.values.workspace,
            sourceName: firstNonBlank(ctx.values.sourceName),
            permissionMode: parseCliPermissionMode(ctx.values.permissionMode),
            timeoutSeconds,
          } satisfies ScriptExecuteInput);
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

  private scriptPodImportCommand() {
    return define({
      name: "import",
      description: "Import a Pod zip archive into Pods in the content home.",
      args: {
        host: commonArgs.host,
        actionId: commonArgs.actionId,
        archive: { type: "string", description: "Path to the Pod zip archive to import." },
        folder: {
          type: "string",
          description: "Local folder name under Pods/. Omit to use the pod.json id.",
        },
      },
      toKebab: true,
      run: async (ctx) => {
        const archivePath = firstNonBlank(ctx.values.archive);
        if (!archivePath) throw new Error("Provide --archive <path.zip>.");
        const result = await this.createScriptingTools(ctx.values).importPod({
          archivePath,
          folder: firstNonBlank(ctx.values.folder),
        });
        console.log(`pod    ${result.id}`);
        console.log(`folder ${result.folder}`);
      },
    });
  }

  private scriptPodExportCommand() {
    return define({
      name: "export",
      description:
        "Export an installed pod as a portable zip archive with its foreign fragments vendored.",
      args: {
        host: commonArgs.host,
        actionId: commonArgs.actionId,
        pod: { type: "string", description: "Manifest id of the pod to export." },
        output: { type: "string", description: "Path of the .zip archive to write." },
      },
      toKebab: true,
      run: async (ctx) => {
        const pod = firstNonBlank(ctx.values.pod);
        const output = firstNonBlank(ctx.values.output);
        if (!pod || !output) throw new Error("Provide --pod <id> and --output <path.zip>.");
        const result = await this.createScriptingTools(ctx.values).exportPod({
          pod,
          archivePath: resolve(output),
        });
        console.log(`archive ${result.archivePath}`);
      },
    });
  }

  /**
   * The CLI's one document address is the key (ADR 0060). Reads send it alone; an act resolves it
   * to the exact session, open id and fence at submit time, so a caller never types a lifetime.
   */
  private documentScope(values: Record<string, unknown>): AdmissionContext {
    const hostBaseUrl = this.resolveHostBaseUrl(values.host);
    const bridgeSessionId = asOptionalString(values.bridgeSessionId);
    const documentKey = firstNonBlank(values.documentKey);
    if (!documentKey) return { hostBaseUrl, bridgeSessionId };
    if (bridgeSessionId)
      throw new Error(
        "Pass --document-key or --bridge-session-id, not both: the key's roster row names its session.",
      );
    return {
      hostBaseUrl,
      documentKey,
      resolveTarget: () => resolveDocumentScope(documentKey, { hostBaseUrl }),
    };
  }

  private createScriptingTools(
    values: Record<string, unknown>,
    scriptTimeoutSeconds?: number,
  ): ScriptingTools {
    return new ScriptingTools({
      ...this.documentScope(values),
      actionId: asOptionalString(values.actionId),
      timeoutMs: scriptClientTimeoutMs(scriptTimeoutSeconds),
      workspaceKey: this.resolveWorkspaceKey(values.workspace),
    });
  }

  private createHostRpcCaller(
    values: Record<string, unknown>,
    scriptTimeoutSeconds?: number,
  ): HostRpcCaller {
    const { hostBaseUrl, bridgeSessionId, documentKey } = this.documentScope(values);
    return new HostRpcCaller({
      hostBaseUrl,
      bridgeSessionId,
      documentKey,
      requestId: asOptionalString(values.actionId),
      ...(scriptTimeoutSeconds != null
        ? { timeoutMs: scriptClientTimeoutMs(scriptTimeoutSeconds) }
        : {}),
    });
  }

  private resolveHostBaseUrl(value?: unknown): string {
    return resolveHostBaseUrl(asOptionalString(value) ?? this.options.hostBaseUrl);
  }

  private resolveWorkspaceKey(value?: unknown): string {
    return resolveWorkspaceKey(asOptionalString(value) ?? this.options.workspaceKey);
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
    description:
      "Revit session for a command that names no document. A document command takes --document-key instead.",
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

function writeHostStatus(
  session: HostOpResponse<"bridge.sessions.summary">,
  probe: HostOpResponse<"host.status">,
) {
  console.log(`host      ${probe.runtimeIdentity}`);
  console.log(`bridge    ${probe.bridgeIsConnected ? "connected" : "disconnected"}`);
  console.log(`session   ${session.sessionId ?? "none"}`);
  console.log(`revit     ${session.revitVersion ?? "unknown"}`);
  console.log(`documents ${session.openDocumentCount}`);
  if (session.activeDocument) console.log(`active    ${session.activeDocument.title}`);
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

function parseOperationVerbosity(value: unknown): "compact" | "hints" | "full" {
  switch (asOptionalString(value) ?? "compact") {
    case "compact":
      return "compact";
    case "hints":
      return "hints";
    case "full":
      return "full";
    default:
      throw new Error("Unknown verbosity. Expected compact, hints, or full.");
  }
}

function parseLogTarget(target: unknown): HostLogTarget {
  switch ((asOptionalString(target) ?? "all").toLowerCase()) {
    case "host":
      return HostLogTarget.Host;
    case "revit":
      return HostLogTarget.Revit;
    case "all":
      return HostLogTarget.All;
    default:
      throw new Error("Unknown log target. Expected host, revit, or all.");
  }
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
  const result: Record<string, unknown> = Object.fromEntries(
    Object.entries(value).filter(([key]) => ["status", "executionId", "diagnostics"].includes(key)),
  );
  if (Array.isArray(result.diagnostics) && result.diagnostics.length > 64) {
    result.diagnosticsTotal = result.diagnostics.length;
    result.diagnosticsTruncated = true;
    const priority = (diagnostic: unknown) => {
      const severity =
        diagnostic && typeof diagnostic === "object" && "severity" in diagnostic
          ? diagnostic.severity
          : undefined;
      return severity === "Error" ? 0 : severity === "Warning" ? 1 : 2;
    };
    result.diagnostics = [...result.diagnostics]
      .sort((a: unknown, b: unknown) => priority(a) - priority(b))
      .slice(0, 64);
  }
  return result;
}
