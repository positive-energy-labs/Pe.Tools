import { timelineReads } from "@pe/product-catalog/contracts";
import { callCatalogRoute } from "@pe/host-contracts/agent/pe-api";
import { linkedCatalog } from "@pe/product-catalog/catalog";
import { createPeClient } from "@pe/host-contracts/agent/pe-api";
import { peRoutes } from "@pe/product-catalog/catalog";
import { pagePublicationSchema, pagePublicationResultSchema } from "@pe/host-contracts/pe-api";
import { scriptSourceBundleRevision } from "@pe/host-contracts/node/script-revision";
import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { contextFetch as fetch } from "@pe/runtime/context";
import {
  sdkSessionSelectionSchema,
  type JsonValue,
  actionControls,
  familiesRouteState,
  routeAddress,
  routeFacingSchema,
  type RouteFacing,
  builtinViewRoute,
  familyCatalogRequest,
  refusalSchema,
  workKey,
  readWorks,
  statelessReadResponse,
  workHandleSchema,
  workTimelineSchema,
  WORK_TIMELINE_READ,
  type ActionReceipt,
  type DetachedAction,
  actionReceiptSchema,
} from "@pe/host-contracts/agent";
import { receiptForModel, submitAction } from "@pe/product-catalog/client/actions";
import {
  runCapability,
  readCapabilityIntent,
  requireDocumentKey,
  resolveDocumentScope,
  resolveOpenDocument,
  type CapabilityIntent,
} from "@pe/product-catalog/node/admission";
import { createTool, type McpToolContext, type PeaToolHost } from "../shared/tool.ts";
import z from "zod";
import {
  capabilityCatalogSchema,
  capabilityActRequestSchema,
  capabilityOpensPlace,
  doCapabilityKindOf,
  capabilityKindSchema,
  capabilityMap,
  capabilityNeedsSchema,
  documentRequestSchema,
  documentKeySchema,
  findCapabilities,
  mentionOf,
  readDocumentMention,
  message,
  parseContributionKey,
  parseRouteKey,
  pageSlugOf,
  type Capability,
  type CapabilityCatalog,
  type DocumentRequest,
  bindFile,
  fileAddressSchema,
  workQuery,
} from "@pe/host-contracts/agent";
import {
  HostRpcCaller,
  type HostOperationCallResult,
  type ResolvedTarget,
} from "@pe/product-catalog/node/host-rpc-caller";
import type { RevitCatalogLoadedFamilies } from "@pe/host-contracts/generated";
import { coerceJsonObject } from "../shared/coerce.ts";
import { peSourceTree } from "./source-tree.ts";

/** A request carries no evidence of which session answered. */
const unresolvedTarget = (): ResolvedTarget => ({ session: null });

/**
 * Open a tool's Place for this conversation: the host runs `open-place` and answers with the
 * Place (PlaceStore.tla). No window is needed; one showing this conversation draws it.
 */
async function openToolPlace(
  client: ReturnType<typeof createPeClient>,
  thread: string,
  route: string,
  target: DocumentRequest | null,
  facing: RouteFacing | undefined,
  subject: Record<string, JsonValue> | undefined,
): Promise<
  { ok: true; place: { id: string } & Record<string, unknown> } | { ok: false; error: string }
> {
  const { hostStart, ticket } = await client.call("places.get", {});
  const opened = await client.response("view.open", {
    params: { route },
    body: {
      requestId: crypto.randomUUID(),
      hostStart,
      ticket,
      thread,
      ...(target ? { target: target.key } : {}),
      ...(subject ? { subject } : {}),
      ...(facing ? { facing } : {}),
    },
  });
  return (await opened.json()) as Awaited<ReturnType<typeof openToolPlace>>;
}

/** `<home>/<path>` as the file Work of `route`; a file whose home holds another route refuses. */
function fileWorkKey(address: string, route: string) {
  const cut = address.indexOf("/");
  const file = fileAddressSchema.safeParse({
    home: address.slice(0, cut),
    path: address.slice(cut + 1),
  });
  if (cut < 1 || !file.success)
    throw new Error(`Expected a file address <home>/<path>, not "${address}".`);
  const key = bindFile(file.data);
  if (key.route !== route)
    throw new Error(`${address} holds route:${key.route} Work, not route:${route}.`);
  return key;
}

async function routeWorkScope(
  host: PeaToolHost,
  target: DocumentRequest,
): Promise<{ query: string; target: ResolvedTarget }> {
  const scope = await resolveOpenDocument(target.key, {
    hostBaseUrl: host.baseUrl,
    bridgeSessionId: target.session,
  });
  return {
    query: new URLSearchParams({ target: target.key }).toString(),
    target: { session: scope.session, documentKey: target.key },
  };
}

export const peFind = createTool({
  id: "pe_find",
  description:
    "Find a capability. No query returns the map: connected Revit sessions with their active document and custody, counts per kind, top rows per kind, and which sources answered. A query ranks rows across host operations (op:), the collaborative route documents you co-edit with the user and their commands (route:), packaged scripts (script:@), Pages (page:@), skills (skill:@), and read-only members (member:@), documents open in Revit (the same SDK document key the user @-mentions; each match's observedAt is when the census last saw it open, or unknown: an old one may be closed now), and Revit's recent documents, not open (recent:<path> or recent:cloud:<region>/<project>/<model>). Filter with kind, needs, mutates. Every row you may run is visible; nothing is tiered, and human and Pea share semantic commands. Each row declares effect query or command; pe_read runs queries and pe_do runs either.",
  inputSchema: z.object({
    query: z.string().optional().describe("Keywords describing what you need."),
    kind: capabilityKindSchema.optional(),
    needs: capabilityNeedsSchema
      .optional()
      .describe(
        "document includes project-document and family-document capabilities. Other needs match exactly. This filters requirements, not current availability.",
      ),
    mutates: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).default(8),
  }),
  execute: async (input, { host }) => {
    const catalog = await readCatalog(host.baseUrl);
    if ("isError" in catalog) return catalog;
    // A human-only row is the person's press, never Pea's move: it is not offered at all.
    const principal = host.caller?.kind ?? "pea";
    const offered = catalog.capabilities.filter(
      (row) => principal !== "anonymous" && row.principal.includes(principal),
    );
    const filtered = input.query || input.kind || input.needs || input.mutates !== undefined;
    if (!filtered)
      return {
        at: catalog.at,
        bridgeSessionId: catalog.bridgeSessionId,
        machine: catalog.machine,
        sources: catalog.sources,
        source: peSourceTree(),
        diagnostics: catalog.diagnostics,
        map: capabilityMap(offered),
        hint: "Query pe_find for rows. pe_read runs queries; pe_do runs commands and queries. Pass documentKey for every document capability, and session from pe_find if the key is ambiguous. Nothing asks before a command runs. Two acts on a project document come back held for the person at once (synchronize with central, save over or discard its state): report the hold and carry on. A file sent outward is not held; it goes at once with a notice. Draft edits and receipts remain immediate. External MCP and Page callers retain their separate trust boundaries. Unknown effects refuse. Scripts can reach sibling documents and must declare their complete footprint.",
      };
    const rows = findCapabilities(offered, input);
    // An open document is only as current as the census that listed it: its own observation time,
    // never this response's, and "unknown" when the census has none. A stale row may be closed now.
    const documentsObservedAt = catalog.machine.legs.attachments?.observedAtUtc ?? "unknown";
    return {
      at: catalog.at,
      sources: catalog.sources,
      diagnostics: catalog.diagnostics,
      matches: rows.map((row) => ({
        key: row.key,
        kind: row.kind,
        title: row.title,
        description: row.description,
        needs: row.needs,
        mutates: row.mutates,
        principal: row.principal,
        input: row.input,
        package: row.package,
        projection: row.projection,
        ...(row.kind === "document" ? { observedAt: documentsObservedAt } : {}),
      })),
    };
  },
});

const runInputSchema = z.object({
  actionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Retry the original command id after a lost response; omitted ids use this tool call's immutable identity.",
    ),
  file: z
    .string()
    .min(3)
    .max(400)
    .optional()
    .describe(
      "File Work address <home>/<path>, for a route whose Work is one file (route:pods, route:settings). Pods: pod:<id>/<member path> from op:pod.list. Settings: user, firm or project:<id>, then Settings/<owner>.json.",
    ),
  key: z.string().min(1).describe("A capability key from pe_find."),
  input: z.unknown().optional().describe("Matches the row's input schema."),
  documentKey: documentKeySchema
    .optional()
    .describe("Required for document capabilities. Use the key returned by pe_find."),
  session: z
    .string()
    .min(1)
    .optional()
    .describe("With documentKey, constrain the call to this exact Revit session from pe_find."),
  target: z
    .union([sdkSessionSelectionSchema, documentRequestSchema])
    .optional()
    .describe(
      "SDK selection {id} or {pid} for session work. Document requests may instead use flat documentKey and session.",
    ),
  mode: z.enum(["safe", "full"]).optional(),
  expectedRevision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Route rows only: expectedRevision from the route read is required for route:<name>.edit; commands use their declared revision contract.",
    ),
  timeoutSeconds: z.number().min(5).max(900).default(300),
});
type RunInput = z.infer<typeof runInputSchema>;

// MCP tools require an object at the top level; the two strict arms still validate separately.
const peDoInputSchema = z
  .strictObject({
    ...runInputSchema.shape,
    key: runInputSchema.shape.key.optional(),
    timeoutSeconds: z.number().min(5).max(900).optional(),
    kind: z.literal("page").optional(),
    slug: pagePublicationSchema.shape.slug.optional(),
    title: pagePublicationSchema.shape.title.optional(),
    html: pagePublicationSchema.shape.html.optional(),
    width: pagePublicationSchema.shape.width,
  })
  .superRefine((input, context) => {
    const parsed =
      input.kind === "page"
        ? pagePublicationSchema.safeParse(input)
        : runInputSchema.strict().safeParse(input);
    if (!parsed.success)
      for (const issue of parsed.error.issues)
        context.addIssue({ code: "custom", path: issue.path, message: issue.message });
  });

export const peRead = createTool({
  id: "pe_read",
  description:
    "Run one capability that does not mutate: an op: row with mutates false, a route: document read, a skill: body, or a doc: row's mention (its document key and custody, read now), or a recent: row's mention (its path, year and the openWith source that opens it). Refuses mutating rows with a hint to use pe_do. Split from pe_do so reads never wait on an approval prompt. The result names the resolved target.",
  inputSchema: runInputSchema,
  execute: (input, context) =>
    executeTool(input, context, (row) =>
      row.effect === "command"
        ? `'${row.key}' mutates; run it with pe_do under the host's write admission.`
        : null,
    ),
});

export const peDo = createTool({
  id: "pe_do",
  description:
    "Publish a Page with {kind: 'page', slug, title, html, width?}, or run a capability from pe_find. Human and Pea share editable Work and semantic commands. Commands run without asking the user. A result that says held means the act is the person's (synchronize with central, or save over or discard a project document's state): nothing was done and nobody declined, so say what is waiting on them and continue. Stop ends this thread's remaining unstarted commands. Work edits and internal receipts stay immediate. Pass documentKey for every document capability. A Page works on the document in its address; pass documentKey with a Page event to stamp the row with the document you worked on. For retries retain the original actionId and read its receipt; never mint a replacement for an uncertain native outcome.",
  inputSchema: peDoInputSchema,
  toModelOutput: (output) => {
    const parsed = pagePublicationResultSchema.safeParse(output);
    if (!parsed.success) return undefined;
    const { capture, ...result } = parsed.data;
    return {
      type: "content",
      value: [
        {
          type: "text",
          text: JSON.stringify({
            ...result,
            capture: {
              mimeType: capture.mimeType,
              url: capture.url,
              sha256: capture.sha256,
              width: capture.width,
              height: capture.height,
            },
          }),
        },
        { type: "media", mediaType: capture.mimeType, data: capture.data },
      ],
    };
  },
  execute: async (input, context) => {
    if (input.kind === "page") {
      // A harness re-invocation has a new MCP request id, so it is a new action.
      // Only submitAction's transport retries retain that id and mark a re-send.
      const row = await submitAction(
        {
          id: requestIdentity(context),
          key: "page.publish",
          target: { kind: "host" },
          input: pagePublicationSchema.parse(input),
        },
        context.host.baseUrl,
      );
      if (row.state !== "succeeded")
        throw Error(
          `Page publication did not complete: ${"error" in row && row.error ? row.error : row.state}`,
        );
      return row.result;
    }
    const parsed = runInputSchema.parse(input);
    const { key, documentKey, session, target } = parsed;
    if ((target && (documentKey || session)) || (session && !documentKey))
      return refuse(key, "Use documentKey with optional session, or pass target.");
    if (parseContributionKey(key)?.kind === "member")
      return refuse(key, "Members are read/mention-only and cannot execute.");
    if (!doCapabilityKindOf(key))
      return executeTool(parsed, context, (row) => {
        if (row.effect === "command" && (row.kind === "route-doc" || row.key.endsWith(".set")))
          return null;
        return "Use pe_read for this key. Do runs operations, scripts, Pages, tools or Revit commands.";
      });
    try {
      const seed = parsed.actionId ?? requestIdentity(context);
      const principal = context.host.caller;
      const namespace = principal?.kind === "pea" ? principal.thread : (principal?.kind ?? "cli");
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify([namespace, seed])),
      );
      const hex = [...new Uint8Array(digest)]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join("");
      const id =
        z.uuid().safeParse(seed).data ??
        `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      const client = createPeClient(context.host.baseUrl, fetch);
      const body = capabilityActRequestSchema.parse({
        key,
        input: coerceJsonObject(parsed.input),
        mode: parsed.mode,
        id,
        ...(capabilityOpensPlace(key) && {
          opening: {
            requestId: id,
            ...(await client
              .call("places.get", {})
              .then(({ hostStart, ticket }) => ({ hostStart, ticket }))),
          },
        }),
        target: documentKey
          ? { kind: "document", key: documentKey, session }
          : target && "kind" in target
            ? target
            : target && { kind: "sdk-session", selection: target },
      });
      const outcome = await client.call("capabilities.act", { body });
      if (outcome.kind === "refused")
        return { ...refuse(key, JSON.stringify({ refusal: outcome })), refusal: outcome };
      if (outcome.kind !== "executed") return { ok: true, key, result: outcome };
      const { result } = outcome;
      if (result.kind === "immediate") return { ok: true, key, result: result.data };
      const receipt = result.receipt;
      return {
        ok: receipt.state === "succeeded" || Object.hasOwn(actionControls, key.slice(3)),
        key,
        target: receiptTarget(receipt),
        result:
          receipt.key === "scripting.execute" && receipt.state === "succeeded"
            ? scriptResultForModel({
                ok: true,
                key: receipt.key,
                elapsedMs: 0,
                response: receipt.result,
                action: receipt,
              })
            : receiptForModel(receipt),
      };
    } catch (error) {
      return refuse(key, message(error));
    }
  },
});

const pageMutationKey = z.string().refine((key) => pageSlugOf(key) !== null, "Expected a Page key");
export const pePageAppend = createTool({
  id: "pe_page_append",
  description:
    "Append one event to the shared state of a Page. Pass documentKey to stamp the row with the document you worked on; a Page's log is one log for every document it is open on.",
  inputSchema: z.strictObject({
    key: pageMutationKey,
    event: z.record(z.string(), z.unknown()),
    documentKey: z.string().min(1).optional(),
  }),
  // The row names the document Pea worked on, as a Page's own row names its load's (ADR 0062).
  execute: ({ key, event, documentKey }, { host }) =>
    createPeClient(host.baseUrl, fetch).call("page.append", {
      params: { slug: pageSlugOf(key)! },
      body: event,
      ...(documentKey ? { query: { target: documentKey } } : {}),
    }),
});

async function executeTool(
  input: RunInput,
  context: McpToolContext,
  gate: (row: Capability) => string | null,
): Promise<Record<string, unknown>> {
  const { host } = context;
  if (
    (input.target && (input.documentKey !== undefined || input.session !== undefined)) ||
    (input.session && !input.documentKey)
  )
    return refuse(input.key, "Use documentKey with optional session, or pass target.");
  if (input.documentKey)
    input = {
      ...input,
      target: { kind: "document", key: input.documentKey, session: input.session },
    };
  const contribution = parseContributionKey(input.key);
  const requestId = input.actionId ?? requestIdentity(context);
  if (input.key.startsWith("op:")) {
    let target: ResolvedTarget = { session: null };
    let door: CapabilityIntent["door"] | undefined;
    try {
      const key = input.key.slice(3);
      if (key === "family.temporary.acquire")
        throw Error("family.temporary.acquire has no turn-owned release on the harness lane.");
      let intent: CapabilityIntent | undefined;
      {
        const catalog = await readCatalog(host.baseUrl, transportScope(input.target));
        if ("isError" in catalog) return catalog;
        const row = catalog.capabilities.find((row) => row.key === input.key);
        if (!row) throw Error(`Unknown capability '${input.key}'. Find keys with pe_find.`);
        const refused = gate(row);
        if (refused) throw Error(refused);
        intent = await readCapabilityIntent(
          key,
          { hostBaseUrl: host.baseUrl, ...transportScope(input.target) },
          { needs: row.needs, mutates: row.mutates },
        );
      }
      const result = await runCapability(
        key,
        (coerceJsonObject(input.input) ?? {}) as Record<string, unknown>,
        {
          hostBaseUrl: host.baseUrl,
          actionId: requestId,
          receipt: true,
          timeoutMs: input.timeoutSeconds * 1000,
          ...transportScope(input.target),
          resolveTarget: async ({ needs, door: selectedDoor }) => {
            door = selectedDoor;
            const selected = await operationTarget(host, needs, input.target);
            target = { session: selected.bridgeSessionId ?? null };
            return selected;
          },
        },
        intent,
      );
      const action = actionReceiptSchema.safeParse(result).data;
      const call = door === "call" ? (result as HostOperationCallResult) : undefined;
      return {
        ok:
          Object.hasOwn(actionControls, key) ||
          (action ? action.state === "succeeded" : (call?.ok ?? true)),
        key: input.key,
        kind: "op",
        target: action ? receiptTarget(action) : (call?.resolvedTarget ?? target),
        result:
          key === "scripting.execute"
            ? scriptResultForModel(
                action?.state === "succeeded"
                  ? { ok: true, key, elapsedMs: 0, response: action.result, action }
                  : {
                      ok: false,
                      key,
                      elapsedMs: 0,
                      message: action ? `${action.id}: ${action.state}` : "Outcome pending",
                      problem: result,
                      action: action ?? (result as DetachedAction),
                      nextSteps: ["Read/recover the original receipt."],
                    },
              )
            : call
              ? call.ok
                ? call.response
                : call
              : action
                ? receiptForModel(result)
                : result,
        ...(call ? { elapsedMs: call.elapsedMs } : {}),
      };
    } catch (error) {
      const refusal = refusalSchema.safeParse((error as { refusal?: unknown })?.refusal).data;
      return {
        ...refuse(input.key, refusal ? JSON.stringify({ refusal }) : message(error)),
        ...(refusal ? { refusal } : {}),
      };
    }
  }
  if (/^(pod|script|page|skill|member):/.test(input.key) && !contribution)
    return refuse(
      input.key,
      "Legacy or malformed contribution key; obtain a canonical key with pe_find.",
    );
  const catalog = await readCatalog(host.baseUrl, transportScope(input.target));
  if ("isError" in catalog) return catalog;
  const found = catalog.capabilities.find((candidate) => candidate.key === input.key);
  const row = !found || found.kind === "document" ? readDocumentMention(catalog, input.key) : found;
  if (row?.kind === "ambiguous") return refuse(input.key, "ambiguous");
  if (!row && contribution?.kind === "member" && !input.target) {
    const response = await createPeClient(host.baseUrl, fetch).response("contributions.read", {
      query: { key: input.key },
    });
    const result = await response.json();
    return {
      ok: response.ok,
      key: input.key,
      target: unresolvedTarget(),
      result,
    };
  }
  // TODO: docs/features/routes/LEDGER.md#s7-6f559ec645 with no Target, a row that needs a document is absent from the catalog and refuses as
  // "Unknown capability" instead of "no document" (ACP spike 2026-09-26, REPORT2.md reduced run).
  if (!row) return refuse(input.key, `Unknown capability '${input.key}'. Find keys with pe_find.`);
  const caller = host.caller;
  const principal = caller?.kind ?? "pea";
  const pairedOperation =
    caller?.kind === "external-mcp" &&
    caller.device &&
    (row.kind === "op" || row.kind === "script") &&
    row.principal.includes("pea");
  if (principal === "anonymous" || (!row.principal.includes(principal) && !pairedOperation))
    return refuse(
      row.key,
      principal === "external-mcp"
        ? "grant.context-cannot-hold: a paired MCP device calls operations and scripts only."
        : `'${row.key}' is human-only. Ask the user to press it in the ${row.title.split(":")[0]} workspace.`,
    );
  if (
    row.kind === "page" &&
    input.input &&
    !z
      .strictObject({ after: z.number().int().nonnegative().optional() })
      .safeParse(coerceJsonObject(input.input)).success
  )
    return refuse(row.key, "pe_read reads a Page. Use pe_page_append to append an event.");
  const refusal = gate(row);
  if (refusal) return refuse(row.key, refusal);
  // TODO: docs/features/routes/LEDGER.md#s7-eaaaf0f792 a temporary document needs an owner that releases it when the harness turn ends.
  if (row.key === "op:family.temporary.acquire")
    return refuse(
      row.key,
      "family.temporary.acquire has no turn-owned release on the harness lane.",
    );
  if (
    input.target !== undefined &&
    row.kind !== "op" &&
    row.kind !== "script" &&
    !(row.kind === "route-doc" && row.needs === "document")
  )
    return refuse(
      row.key,
      "Target overrides are supported by op: capabilities, Pages and document-owned route Work only.",
    );
  try {
    requireDocumentKey(row.needs, documentTarget(input.target)?.key);
    const outcome = await dispatch(
      host,
      row,
      input,
      caller?.kind === "pea" ? caller.thread : host.carriesContext ? "self" : undefined,
      catalog,
    );
    return {
      key: row.key,
      kind: row.kind,
      package: row.package,
      projection: row.projection,
      ...outcome,
    };
  } catch (error) {
    const refusal = refusalSchema.safeParse((error as { refusal?: unknown } | null)?.refusal).data;
    if (refusal) return { ...refuse(row.key, JSON.stringify({ refusal })), refusal };
    return refuse(row.key, message(error));
  }
}

/** A receipt names its document by the key it was admitted on; only a session act names a session. */
function receiptTarget(row: ActionReceipt): ResolvedTarget {
  return {
    session: row.target.kind === "session" ? row.target.session : null,
    ...(row.target.kind === "document" ? { documentKey: row.target.key } : {}),
  };
}

type Outcome = {
  ok: boolean;
  target: ResolvedTarget;
  result: unknown;
  elapsedMs?: number;
  source?: Capability["package"];
  bytesBase64?: string;
};

async function dispatch(
  host: PeaToolHost,
  row: Capability,
  input: RunInput,
  viewThread?: string,
  catalog?: CapabilityCatalog,
): Promise<Outcome> {
  const coerced = coerceJsonObject(input.input);
  const payload: Record<string, unknown> =
    coerced && typeof coerced === "object" ? (coerced as Record<string, unknown>) : {};
  const scopeTarget = unresolvedTarget();
  // Linked catalog, not row.kind, owns execution; `op:` keys returned earlier, so this is a Pe route.
  if (linkedCatalog().entries.get(row.key)?.discovery?.key === row.key) {
    const response = await callCatalogRoute(host.baseUrl, row.key, payload, fetch);
    const result = await response.json();
    // A link the model may hand on names the host's real address, never the call's private origin.
    if (response.ok && result.artifact?.url)
      result.artifact.url = new URL(result.artifact.url, host.publicBaseUrl).toString();
    return {
      ok: response.ok,
      target:
        response.ok && result.target
          ? (parseTarget(result.target) ?? { session: null })
          : { session: null },
      result,
    };
  }
  switch (row.kind) {
    case "op":
      throw Error("Operation capabilities use the shared invocation adapter");
    case "tool":
    case "revit":
      throw Error(`This Pea door does not handle ${row.key}.`);
    case "document":
    case "recent": {
      // Reading a document pointer is its mention: the facts a first hop needs, read now.
      if (!catalog) throw Error("A document row needs the catalog it was read from.");
      return { ok: true, target: scopeTarget, result: mentionOf(row, catalog) };
    }
    case "page": {
      if (input.target) throw Error("A Page shelf takes no Revit target override.");
      const slug = pageSlugOf(row.key);
      if (slug === null) throw Error(`Invalid Page key '${row.key}'.`);
      const client = createPeClient(host.baseUrl, fetch);
      const params = { slug };
      const read = async (response: Response) => ({
        ok: response.ok,
        result: await response.json(),
      });
      const cursor = z
        .strictObject({ after: z.number().int().nonnegative().optional() })
        .parse(payload);
      const state = await read(await client.response("page.state", { params, query: cursor }));
      return { ...state, target: scopeTarget };
    }
    case "skill":
    case "member": {
      const answer = await contributionRead(host, row);
      return {
        ok: true,
        target: scopeTarget,
        result: answer.content,
        source: row.package,
        bytesBase64: answer.bytesBase64,
      };
    }
    case "script": {
      const document = documentTarget(input.target);
      const outcome = await createPeClient(host.baseUrl, fetch).call("capabilities.act", {
        body: capabilityActRequestSchema.parse({
          key: row.key,
          input: payload,
          target: document,
          mode: "safe",
        }),
      });
      if (outcome.kind === "executed") {
        const { result } = outcome;
        return result.kind === "immediate"
          ? { ok: true, target: scopeTarget, result: result.data }
          : {
              ok: result.receipt.state === "succeeded",
              target: receiptTarget(result.receipt),
              result: receiptForModel(result.receipt),
            };
      }
      return { ok: false, target: scopeTarget, result: outcome };
    }
    case "route-doc":
    case "route-command": {
      // One executor for every leasing route's projected row (`viewRoutes`). The host's channel
      // rechecks the live registration, so a withdrawn or unregistered route refuses there.
      const view = row.source === "browser Page" ? /^route:(.+)\.(view|set)$/.exec(row.key) : null;
      const route = view?.[1];
      if (view && route) {
        if (!viewThread) throw Error("This MCP server has no thread (no harness context).");
        const client = createPeClient(host.baseUrl, fetch);
        const read = (instance: unknown) =>
          client.response("view.get", {
            params: { route },
            query: {
              thread: viewThread,
              ...(typeof instance === "string" ? { instance } : {}),
            },
          });
        let response: Response;
        if (view[2] === "view") response = await read(payload.instance);
        else {
          const { place: named, facing: face, ...rest } = payload;
          const facing = face === undefined ? undefined : routeFacingSchema.parse(face);
          if (facing && named !== undefined) throw Error("facing opens the tool: omit place.");
          const builtin = builtinViewRoute(route);
          const spec = builtin && routeAddress(builtin).agent;
          // Values the lease takes open the Place on them (one step); a name the view's facts
          // must resolve opens the Place, then sets.
          const lease =
            named === undefined && spec && !spec.resolve && Object.keys(rest).length
              ? spec.patch.safeParse(rest)
              : undefined;
          const subject = lease?.success ? lease.data : undefined;
          let place = typeof named === "string" ? named : undefined;
          let opened: Record<string, unknown> | undefined;
          if (place === undefined) {
            const answer = await openToolPlace(
              client,
              viewThread,
              route,
              documentTarget(input.target) ?? null,
              facing,
              subject,
            );
            if (!answer.ok) return { ok: false, target: { session: null }, result: answer };
            opened = answer;
            place = answer.place.id;
          }
          let patch: Record<string, unknown> = rest;
          let refused: string | null = null;
          // An open on a face alone, or on its subject, sets nothing: the opened Place is the answer.
          const openedOnly = !Object.keys(rest).length || !!subject;
          if (spec && spec.resolve && !openedOnly) {
            // A name resolves against the ids a mounted view's facts hold, or not at all.
            const mounted = await read(undefined);
            const lease = mounted.ok
              ? ((await mounted.json()) as { facts?: Record<string, unknown> })
              : null;
            const resolved = lease
              ? spec.resolve(rest, lease.facts ?? {})
              : {
                  ok: false as const,
                  error: `No window shows ${route} for this conversation, so a name cannot be resolved; pass the key's own value (route:${route}.view lists them when a window is open).`,
                };
            if (resolved.ok) patch = resolved.patch;
            else refused = resolved.error;
          }
          response = refused
            ? Response.json({ ok: false, error: refused }, { status: 409 })
            : openedOnly
              ? Response.json(opened ?? { ok: true, place: { id: place } })
              : await client.response("view.set", {
                  params: { route },
                  body: peRoutes["view.set"].body.parse({ thread: viewThread, place, patch }),
                });
        }
        const result = (await response.json()) as Record<string, unknown>;
        const context = (result.context ?? {}) as Record<string, unknown>;
        if (route === "families" && response.ok && typeof context.readingId === "string") {
          const reference = await fetch(
            `${host.baseUrl}/families/readings?id=${encodeURIComponent(context.readingId)}&format=reference`,
          );
          if (reference.ok) {
            const reading = (await reference.json()) as Record<string, unknown>;
            const absolute = (entry: unknown) => {
              if (
                entry &&
                typeof entry === "object" &&
                typeof (entry as { url?: unknown }).url === "string"
              )
                (entry as { url: string }).url = new URL(
                  (entry as { url: string }).url,
                  host.publicBaseUrl,
                ).toString();
            };
            absolute(reading.artifact);
            absolute((reading.apsParametersCache as { artifact?: unknown } | undefined)?.artifact);
            result.reading = reading;
          } else
            result.readingError = `Retained reading reference unavailable (${reference.status})`;
        }
        const observed = context.document as { key?: unknown } | undefined;
        return {
          ok: response.ok,
          target: {
            session: null,
            ...(typeof observed?.key === "string" ? { documentKey: observed.key } : {}),
          },
          result,
        };
      }
      const parsed = parseRouteKey(row.key);
      if (parsed && row.source === "route graph")
        return { ok: true, target: scopeTarget, result: await routeGraph(host, parsed.route) };
      if (!parsed) throw new Error(`Malformed route key '${row.key}'.`);
      // A route whose Work is one file (`routeNeeds` "nothing") is named by that file, not a document.
      const fileWork = row.needs === "nothing";
      if (fileWork && input.file === undefined)
        throw new Error(
          `route:${parsed.route} is one file's Work: pass file "<home>/<path>" (op:pod.list names Pods members; Settings is <user|firm|project:<id>>/Settings/<owner>.json).`,
        );
      if (input.file !== undefined && !fileWork)
        throw new Error(`file names a file's Work; route:${parsed.route} binds a document.`);
      const file = input.file === undefined ? undefined : fileWorkKey(input.file, parsed.route);
      const document = documentTarget(input.target);
      const scope = file
        ? { query: new URLSearchParams(workQuery(file)).toString(), target: unresolvedTarget() }
        : document
          ? await routeWorkScope(host, document)
          : { query: "", target: unresolvedTarget() };
      if (parsed.member === undefined) {
        const result = peaWorkValue(
          await routeFetch(host, parsed.route, scope.query),
          payload.schema === true,
        );
        if (parsed.route === familiesRouteState.route && !("isError" in result))
          result.hint =
            "This is authored Work. Read route:families.view for the currently visible matrix or past reading; no matrix read is started.";
        // ponytail: families is the only route keyed by loaded Revit types; generalize when a second route needs it
        if (parsed.route !== familiesRouteState.route || "isError" in result)
          return { ok: !("isError" in result), target: scope.target, result };
        const document = familiesRouteState.schema.safeParse(result.doc).data;
        const familyScope = document?.scope.edit?.value;
        if (!familyScope)
          return {
            ok: true,
            target: scope.target,
            result: { ...result, hint: "Set scope.edit first." },
          };
        try {
          const catalogRow = catalog?.capabilities.find(
            (candidate) => candidate.key === "op:revit.catalog.loaded-families",
          );
          if (!catalogRow) throw Error("Loaded-families catalog capability unavailable.");
          const target = await operationTarget(host, catalogRow.needs, input.target);
          const catalogResult = await new HostRpcCaller({
            hostBaseUrl: host.baseUrl,
            ...target,
            timeoutMs: input.timeoutSeconds * 1000,
          }).callOperation("revit.catalog.loaded-families", familyCatalogRequest(familyScope));
          if (!catalogResult.ok) throw Error(catalogResult.message);
          const response = catalogResult.response as RevitCatalogLoadedFamilies.Res.Response;
          return {
            ok: true,
            target: scope.target,
            result: {
              ...result,
              scopeTypes: response.families.map((family) => ({
                familyName: family.familyName,
                typeNames: family.types.map((type) => type.typeName),
              })),
            },
          };
        } catch (error) {
          return {
            ok: true,
            target: scope.target,
            result: { ...result, scopeTypesError: message(error) },
          };
        }
      }
      if (row.kind === "route-doc") {
        if (input.expectedRevision === undefined)
          throw new Error(`Read route:${parsed.route} first and pass its expectedRevision.`);
        if (parsed.member === "history") {
          const direction = payload.direction;
          if (direction !== "undo" && direction !== "redo")
            throw new Error(
              `route:${parsed.route}.history needs payload {direction: undo | redo}.`,
            );
          const result = await timelineStep(
            host,
            parsed.route,
            scope.query,
            direction,
            input.expectedRevision,
            scope.target,
          );
          return { ok: !("isError" in result), target: scope.target, result };
        }
        return routeWrite(host, parsed.route, scope, input.expectedRevision, {
          patches: Array.isArray(payload.patches) ? payload.patches : [],
        });
      }
      throw Error(`Unknown route operation '${row.key}'`);
    }
  }
}

/** Workspace Work and browser leases keep their own addressing contracts. */
/**
 * Pea's Work value: doc, handle and provenance as the host read them. The transport JSON
 * Schema (74557 bytes against a 180-byte Work doc, Driver C13) stays out unless the read asks
 * `{schema: true}`; the host still validates every write against it.
 */
function peaWorkValue(result: Record<string, unknown>, withSchema = false) {
  if (withSchema || "isError" in result || !("schema" in result)) return result;
  const { schema: _schema, ...work } = result;
  return {
    ...work,
    schemaHint: "Pass input {schema: true} to this read for the Work JSON Schema.",
  };
}

async function contributionRead(host: PeaToolHost, row: Capability) {
  if (!row.package) throw Error("Contribution has no admitted source");
  // Named runs follow edits even while the inventory row is cached. Explicit HTTP pins
  // and sealed Work keep their revision; a named run validates the current whole bundle.
  const script = row.kind === "script";
  const query = new URLSearchParams({
    key: row.key,
    ...(!script ? { sha256: row.package.sha256 } : {}),
  });
  const response = await createPeClient(host.baseUrl, fetch).response("contributions.read", {
    query: Object.fromEntries(query),
  });
  const answer = (await response.json()) as {
    content: string;
    bytesBase64: string;
    sha256: string;
    folder?: string;
    sourceBundle?: { files: { path: string; bytesBase64: string }[] };
    error?: string;
  };
  const revision = script
    ? answer.sourceBundle && scriptSourceBundleRevision(answer.sourceBundle)
    : row.package.sha256;
  if (!response.ok || !revision || answer.sha256 !== revision)
    throw Error(answer.error ?? "Admitted contribution revision unavailable");
  if (script) row.package = { ...row.package, sha256: revision };
  return answer;
}

function documentTarget(target: RunInput["target"]): DocumentRequest | undefined {
  return target && "kind" in target ? target : undefined;
}

function transportScope(target: RunInput["target"]): HostSessionScope {
  if (!target) return {};
  return "kind" in target
    ? { documentKey: target.key, bridgeSessionId: target.session }
    : { session: target };
}

/**
 * A succeeded script returns its output once: the durable action repeats it with the captured source
 * bundle, so the model gets a pointer to the complete receipt instead. Failures pass through whole.
 */
function scriptResultForModel(result: HostOperationCallResult): unknown {
  if (!result.ok || result.action?.state !== "succeeded") return result;
  const { action, ...call } = result;
  const response = call.response as
    | { status?: string; diagnostics?: { stage?: string; severity?: string }[] }
    | undefined;
  const diagnostics = response?.diagnostics;
  return {
    ...call,
    ...(response?.status === "Succeeded" && diagnostics
      ? {
          response: {
            ...response,
            // Successful reference resolution is noise; the receipt keeps every diagnostic.
            diagnostics: diagnostics.filter(
              (d) => !(d.stage === "resolve" && d.severity === "Info"),
            ),
            diagnosticCounts: diagnostics.reduce<Record<string, number>>((counts, d) => {
              const stage = d.stage ?? "unknown";
              counts[stage] = (counts[stage] ?? 0) + 1;
              return counts;
            }, {}),
          },
        }
      : {}),
    action: { id: action.id, state: action.state },
    fullReceipt: { key: "op:action.read", input: { id: action.id } },
  };
}

async function operationTarget(
  host: PeaToolHost,
  needs: string,
  override: RunInput["target"],
): Promise<HostSessionScope> {
  if (needs === "nothing") {
    if (override !== undefined) throw Error("This capability needs no Revit target.");
    return {};
  }
  if (needs === "session") {
    if (override && "kind" in override) throw Error("A session capability takes SDK id or pid");
    return { session: override };
  }
  const document = documentTarget(override);
  if (!document) throw Error("Target choose: missing. Pass documentKey from pe_find.");
  return resolveDocumentScope(
    document.key,
    { hostBaseUrl: host.baseUrl, bridgeSessionId: document.session },
    capabilityNeedsSchema.parse(needs),
  );
}

/** An authored patch uses the revision observed by its caller. */
async function routeWrite(
  host: PeaToolHost,
  route: string,
  scope: Awaited<ReturnType<typeof routeWorkScope>>,
  expectedRevision: number,
  body: Record<string, unknown>,
): Promise<Outcome> {
  const { query } = scope;
  const result = await routeFetch(host, route, query, {
    ...body,
    expectedRevision,
    press: null,
    kind: "apply",
  });
  // A command whose receipt names the target it resolved to (instances, pods) wins over the Target.
  const receipt = (result.result ?? result) as { target?: unknown };
  const target = receipt && typeof receipt === "object" ? parseTarget(receipt.target) : null;
  return {
    ok: !("isError" in result),
    target: target ?? scope.target,
    result,
  };
}

function parseTarget(value: unknown): ResolvedTarget | null {
  // A read's own `target` is the bare document key it read (ADR 0060).
  if (typeof value === "string") return { session: null, documentKey: value };
  if (!value || typeof value !== "object") return null;
  const record = value as { session?: unknown; key?: unknown; documentKey?: unknown };
  const documentKey = record.documentKey ?? record.key;
  return {
    session: typeof record.session === "string" ? record.session : null,
    ...(typeof documentKey === "string" ? { documentKey } : {}),
  };
}

/**
 * One stateless evaluation of a registered host read (`reads.value`): its value and the Works it
 * read (its `work:` deps). The host holds nothing for Pea afterwards.
 */
async function valueOnce(host: PeaToolHost, read: string, args: unknown) {
  const response = await createPeClient(host.baseUrl, fetch).response("reads.value", {
    body: { read, args },
  });
  const answer = statelessReadResponse(z.unknown()).safeParse(await response.json()).data;
  return { status: response.status, value: answer?.value, works: readWorks(answer?.deps ?? []) };
}

/**
 * Pea's undo and redo go through the host Timeline's one step door (ADR 0042), as a person's do:
 * read `work.timeline` for this Place, then send back the step it offers. The host picks Pea's own
 * last step, refuses one a Revit write already consumed, and adds the findings Work itself.
 */
async function timelineStep(
  host: PeaToolHost,
  route: string,
  queryString: string,
  direction: "undo" | "redo",
  expectedRevision: number,
  target: ResolvedTarget,
): Promise<Record<string, unknown>> {
  const view = await routeFetch(host, route, queryString);
  const key = workHandleSchema.safeParse(view.handle).data?.key;
  if (!key || view.revision !== expectedRevision)
    throw new Error(
      `Work changed before restoring. Read route:${route} again and pass its expectedRevision.`,
    );
  // The read that names a route's Place: the Works its page reads beside its own. A read that
  // refuses adds no member: the owner still steps.
  const place = timelineReads[route];
  const read =
    place && target.documentKey
      ? ((await valueOnce(host, place, { target: target.documentKey }).catch(() => null))?.works ??
        [])
      : [];
  // The owner first: a duplicate read key must not replace it.
  const works = [...new Map([key, ...read].map((member) => [workKey(member), member])).values()];
  const { status, value } = await valueOnce(host, WORK_TIMELINE_READ, { works });
  const timeline = workTimelineSchema.safeParse(value).data;
  if (!timeline) throw new Error(`The Timeline for route:${route} could not be read (${status}).`);
  const expected = timeline[direction];
  if (!expected)
    throw new Error(
      timeline.refusal[direction] ?? `Nothing of Pea's to ${direction} on route:${route}.`,
    );
  return routeFetch(host, route, queryString, { direction, works, expected }, "work.history");
}

async function routeGraph(host: PeaToolHost, route: string): Promise<unknown> {
  const response = await createPeClient(host.baseUrl, fetch).response("reads.value", {
    body: { read: `route:${route}`, args: {} },
  });
  if (!response.ok) throw Error(`Route graph ${route} unavailable: ${await response.text()}`);
  return statelessReadResponse(z.unknown()).parse(await response.json()).value;
}

async function routeFetch(
  host: PeaToolHost,
  route: string,
  queryString: string,
  body?: unknown,
  write: "work.apply" | "work.history" = "work.apply",
): Promise<Record<string, unknown>> {
  const client = createPeClient(host.baseUrl, fetch);
  const params = { route };
  const query = Object.fromEntries(new URLSearchParams(queryString));
  const response =
    body !== undefined
      ? write === "work.history"
        ? await client.response("work.history", {
            params,
            query,
            body: peRoutes["work.history"].body.parse(body),
          })
        : await client.response("work.apply", {
            params,
            query,
            body: peRoutes["work.apply"].body.parse(body),
          })
      : await client.response("work.get", { params, query });
  const wire = (await response.json()) as Record<string, unknown>;
  if (body === undefined && response.ok) wire.graph = await routeGraph(host, route);
  const payload = response.ok
    ? wire
    : ((wire.error as { details?: Record<string, unknown> })?.details ?? wire);
  if (!response.ok || payload.ok === false) {
    const hint = payload.hint ?? payload.agentHint ?? payload.error;
    return {
      isError: true,
      content: typeof hint === "string" ? hint : `request failed (${response.status})`,
      ...payload,
    };
  }
  return payload;
}

/** The one capability read: `GET /pe/capabilities`. Shared by the three doors and `pea host operations`. */
export async function readCatalog(
  url: string,
  scope: HostSessionScope = {},
): Promise<CapabilityCatalog | { isError: true; content: string }> {
  try {
    const query = new URLSearchParams();
    const { documentKey } = scope;
    if (documentKey) query.set("target", documentKey);
    if (scope.bridgeSessionId) query.set("session", scope.bridgeSessionId);
    if (scope.session) query.set("sdk", JSON.stringify(scope.session));
    const response = await createPeClient(url, fetch).response("capabilities.find", {
      query: Object.fromEntries(query),
    });
    const parsed = capabilityCatalogSchema.safeParse(await response.json());
    if (!response.ok || !parsed.success)
      return { isError: true, content: `GET ${url}/pe/capabilities failed (${response.status}).` };
    return parsed.data;
  } catch (error) {
    return {
      isError: true,
      content: `Couldn't reach the host at ${url} (${message(error)}). Is the host running?`,
    };
  }
}

/** A refusal carries no resolved session. */
function refuse(key: string, content: string) {
  return { isError: true, ok: false, key, content, target: unresolvedTarget() };
}

function requestIdentity(context: McpToolContext): string {
  const agentId = context.agent.toolCallId.trim();
  if (agentId) return agentId;
  const mcpId = context.mcp.extra.requestId;
  if (mcpId !== undefined && String(mcpId).trim()) return String(mcpId);
  return crypto.randomUUID();
}
/**
 * A direct tool, not a catalog row: it mutates nothing in Revit, so it crosses no document grant
 * and no principal filter. The host stamps commit, install, thread and turn (owner ruling
 * 2026-10-14: agent feedback leaves the machine automatically while users are coworkers).
 */
export const peFeedback = createTool({
  id: "pe_feedback",
  description:
    "Report a defect or gap in Pea's own tooling to the Pe.Tools maintainers: a tool that returned something false, a failure whose error did not explain itself, a description or doc that misled you, a capability you needed and could not find, a slow or flaky path, or a workaround you had to invent. File it the moment you notice, then keep working; it never blocks the turn and never reaches the user as a question. Name the surface exactly (tool name, op key, route, skill, or repo path:line from the shipped source tree), say what you expected and what happened, and attach any receipt or request ids you hold. The host stamps commit, install, thread and turn; never fill those. Never include personal information (names, emails, usernames, machine names) or model, document or project content; describe the tooling, not the work. Not for the user's model, drawing or design problems, and not for asking the user anything: the reply owns those. Not a substitute for reading a failure before retrying. Returns a feedbackId. One report per distinct defect per thread.",
  inputSchema: peRoutes["agent-feedback.submit"].body,
  execute: async (input, { host }) => {
    try {
      const response = await createPeClient(host.baseUrl, fetch).response("agent-feedback.submit", {
        body: input,
      });
      const answer = (await response.json()) as { feedbackId?: unknown };
      if (response.ok && typeof answer.feedbackId === "string")
        return { feedbackId: answer.feedbackId };
      return {
        isError: true,
        content: `Feedback was not kept (${response.status}); keep working.`,
      };
    } catch (error) {
      return { isError: true, content: `Feedback was not kept (${message(error)}); keep working.` };
    }
  },
});
