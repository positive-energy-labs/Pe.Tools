import * as Agent from "@pe/host-contracts/agent";
import { createPeClient, httpRoutes } from "@pe/host-contracts/agent/pe-api";
import { documentRequestSchema } from "@pe/host-contracts/agent/target";
import { productCells, timelineReads } from "@pe/product-catalog/contracts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { mentionOf, readDocumentMention } from "./mention.ts";

import type { HostSessionScope } from "@pe/host-contracts/operation-types";
import { pagePublicationSchema } from "@pe/host-contracts/pe-api";
import { linkedCatalog, peRoutes } from "@pe/product-catalog/catalog";
import { contextFetch as fetch } from "@pe/runtime/context";

import type { RevitCatalogLoadedFamilies } from "@pe/host-contracts/generated";
import { receiptForModel, runningForModel, submitAction } from "@pe/product-catalog/client/actions";
import { HostRpcCaller, type ResolvedTarget } from "../shared/host-rpc-caller.ts";
import { coerceJsonObject } from "../shared/coerce.ts";
import {
  assertPendingDoMatch,
  callHostDoRaw,
  cliDo,
  readPlaceOpening,
} from "../shared/scripting.ts";
import { createTool, type McpToolContext, type PeaToolHost } from "../shared/tool.ts";
import { peSourceTree } from "./source-tree.ts";

type DocumentRequest = z.infer<typeof documentRequestSchema>;

const doorOrder = (a: Agent.Capability, b: Agent.Capability) =>
  Number(b.kind === "skill") - Number(a.kind === "skill") ||
  Number(b.kind === "op") - Number(a.kind === "op") ||
  b.rank - a.rank;
const lead = (rows: readonly Agent.Capability[], count: number) =>
  rows.slice(0, count).map(({ key, title }) => ({ key, title }));

const whose = ({ home }: Agent.Capability) =>
  home && { from: home === "firm" ? "your firm" : "you" };
const firstSentence = (text: string) => text.split(/(?<=[.!?])\s/, 1)[0]!.slice(0, 200);

function capabilityMap(rows: readonly Agent.Capability[]) {
  const installed = rows.filter((row) => !row.family && row.kind !== "skill");
  return {
    total: rows.length,
    skills: rows
      .filter((row) => row.kind === "skill")
      .sort((a, b) => Number(Boolean(b.home)) - Number(Boolean(a.home)))
      .map((row) => ({
        key: row.key,
        title: row.title,
        ...whose(row),
        when: firstSentence(row.description),
      })),
    families: Agent.capabilityFamilyIds.map((family) => {
      const of = rows.filter((row) => row.family === family).sort(doorOrder);
      return { family, count: of.length, top: lead(of, 2) };
    }),
    installed: Agent.capabilityKindSchema.options.flatMap((kind) => {
      const of = installed.filter((row) => row.kind === kind).sort((a, b) => b.rank - a.rank);
      return of.length ? [{ kind, count: of.length, top: lead(of, 4) }] : [];
    }),
  };
}

async function callCatalogRoute(
  base: string,
  key: string,
  input: unknown,
  transport: typeof fetch = fetch,
): Promise<Response> {
  const id = key.replace(/^route:/, "") as keyof Agent.Routes;
  const row = httpRoutes[id];
  if (!row?.discovery) throw Error(`No callable catalog route: ${key}`);
  const url = new URL(row.path, base);
  if (row.method === "GET") {
    url.searchParams.set(
      "query",
      JSON.stringify(row.discovery.input ? row.discovery.input.parse(input) : input),
    );
    return transport(url);
  }
  return transport(url, {
    method: row.method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(row.body.parse(input)),
  });
}

const missingDocument = (capability: string) =>
  Error(
    `'${capability}' acts on one open document and none was named. Pass its documentKey from pe_find.`,
  );
const requireDocumentKey = (row: Agent.Capability, key: string | undefined) => {
  if (
    row.needs !== "nothing" &&
    row.needs !== "session" &&
    !Agent.documentKeySchema.safeParse(key).success
  )
    throw missingDocument(row.key);
};

function fileWorkKey(address: string, route: string) {
  const cut = address.indexOf("/");
  const file = Agent.fileAddressSchema.safeParse({
    home: address.slice(0, cut),
    path: address.slice(cut + 1),
  });
  if (cut < 1 || !file.success)
    throw Error(`Expected a file address <home>/<path>, not "${address}".`);
  const key = Agent.bindFile(file.data);
  if (key.route !== route)
    throw Error(`${address} holds route:${key.route} Work, not route:${route}.`);
  return key;
}

function routeWorkScope(target: DocumentRequest, catalog?: Agent.CapabilityCatalog) {
  const matches = catalog
    ? Agent.machineAttachments(catalog.machine).flatMap((a) =>
        (a.documents ?? [])
          .filter((d) => d.key === target.key && (!target.session || a.session === target.session))
          .map(() => a.session),
      )
    : [];
  if (matches.length > 1)
    throw Error(
      `Document '${target.key}' is open more than once. Resend with documentKey and session set to one of: ${matches.join(", ")}.`,
    );
  return {
    query: new URLSearchParams({ target: target.key }).toString(),
    target: {
      session: matches[0] ?? target.session ?? null,
      documentKey: target.key,
    } satisfies ResolvedTarget,
  };
}

type InputSchema = {
  const?: unknown;
  type?: string;
  properties?: Record<string, InputSchema>;
  anyOf?: InputSchema[];
  oneOf?: InputSchema[];
};
const inputNames = ({ properties = {}, anyOf = [], oneOf = [] }: InputSchema): string[] => [
  ...new Set([...Object.keys(properties), ...[...anyOf, ...oneOf].flatMap(inputNames)]),
];
const compactRow = (row: Agent.Capability) => ({
  key: row.key,
  kind: row.kind,
  title: row.title,
  ...whose(row),
  summary: firstSentence(row.description),
  needs: row.needs,
  effect: row.effect,
  inputs: inputNames(row.input),
});

const isBinaryMember = (content: unknown, bytesBase64: unknown) =>
  typeof bytesBase64 === "string" &&
  bytesBase64.length > 0 &&
  (typeof content !== "string" || !content || content.includes("\0") || content.includes("\uFFFD"));

function compactReason(reason: string): string {
  const parts = [...new Set(reason.split("; ").filter(Boolean))];
  let out = "";
  for (const [i, part] of parts.entries()) {
    const next = out ? `${out}; ${part}` : part;
    if (next.length + (i < parts.length - 1 ? 16 : 0) <= 240) out = next;
    else if (out) return `${out} (+${parts.length - i} more)`;
    else return `${part.slice(0, 220)}...${parts.length > 1 ? ` (+${parts.length - 1} more)` : ""}`;
  }
  return out || reason;
}
const compactSources = (sources: Agent.CapabilityCatalog["sources"]) =>
  Object.fromEntries(
    Object.entries(sources).map(([name, source]) => [
      name,
      source.reason ? { ...source, reason: compactReason(source.reason) } : source,
    ]),
  );

export const peFind = createTool({
  id: "pe_find",
  description:
    "Find what Pe can do, in plain words. No arguments returns the map: connected Revit sessions with their active document and custody, every skill with when to use it (yours and your firm's first; read one with pe_read and its key before the work it covers), every capability family with its count and lead doors, what is installed on this computer (Pod scripts, Pages, members), and which sources answered. family lists every door in one family. query ranks every door by the words a coworker would use (what they want done, not our names for it) across host operations (op:), the collaborative route documents you co-edit with the user and their commands (route:), packaged scripts (script:@), Pages (page:@), skills (skill:@), and read-only members (member:@), documents open in Revit (the same SDK document key the user @-mentions; each match's observedAt is when the census last saw it open, or unknown: an old one may be closed now), and Revit's recent documents, not open (recent:<path> or recent:cloud:<region>/<project>/<model>). A query that matches nothing answers the families instead. Narrow with family, kind, needs, mutates. Every row you may run is visible; nothing is tiered, and human and Pea share semantic commands. Matches are short: a one-sentence summary and input field names. Pass key for one row's full description and its input and output schemas before you first call it. Each row declares effect query or command; pe_read runs queries and pe_do runs either.",
  inputSchema: z.object({
    key: z
      .string()
      .min(1)
      .optional()
      .describe("One exact capability key: answers that row with its full schemas."),
    query: z
      .string()
      .optional()
      .describe("What you need, in the words the person used or a few keywords."),
    family: Agent.capabilityFamilySchema
      .optional()
      .describe("One family from the map: alone it lists every door in that family."),
    kind: Agent.capabilityKindSchema.optional(),
    needs: Agent.capabilityNeedsSchema
      .optional()
      .describe(
        "document includes project-document and family-document capabilities. Other needs match exactly. This filters requirements, not current availability.",
      ),
    mutates: z.boolean().optional(),
    documentKey: Agent.documentKeySchema
      .optional()
      .describe(
        "An open document's key from the map. With it, Revit's own ribbon commands (kind revit) are listed and each operation says whether that Revit can run it now.",
      ),
    session: z
      .string()
      .min(1)
      .optional()
      .describe("With documentKey, the exact Revit session when two have the document open."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Default 8 for a query, 50 for a family listing."),
  }),
  execute: async (input, { host }) => {
    if (input.kind === "revit") {
      if (!input.documentKey)
        return refuse(
          input.key ?? "kind:revit",
          "Revit's ribbon commands belong to one open document: pass its documentKey from pe_find's map.",
        );
      const response = await createPeClient(host.baseUrl, fetch).response("capabilities.find", {
        query: {
          kind: "revit",
          target: input.documentKey,
          ...(input.session && { session: input.session }),
          ...(input.key && { key: input.key }),
          ...(input.query && { query: input.query }),
          limit: String(input.limit ?? 50),
        },
      });
      const ribbon = Agent.capabilitySearchSchema.safeParse(await response.json());
      if (!response.ok || !ribbon.success)
        return refuse("kind:revit", `GET /pe/capabilities failed (${response.status}).`);
      return {
        matches: ribbon.data.capabilities.map(compactRow),
        hint: "Run one with pe_do {key, documentKey}.",
        sources: compactSources(ribbon.data.sources),
      };
    }
    const catalog = await readCatalog(host.baseUrl, {
      documentKey: input.documentKey,
      bridgeSessionId: input.session,
    });
    if ("isError" in catalog) return catalog;
    const filtered =
      input.key ||
      input.query ||
      input.family ||
      input.kind ||
      input.needs ||
      input.mutates !== undefined;
    if (!filtered)
      return {
        at: catalog.at,
        bridgeSessionId: catalog.bridgeSessionId,
        machine: catalog.machine,
        sources: compactSources(catalog.sources),
        source: await peSourceTree().catch((error) => ({ unavailable: Agent.message(error) })),
        diagnostics: catalog.diagnostics,
        map: capabilityMap(catalog.capabilities),
        hint: "Pass family for every door in one family, or query in plain words to rank all of them; then pass one row's key for its schemas. pe_read runs queries; pe_do runs commands and queries. Pass documentKey for every document capability, and session from pe_find if the key is ambiguous. Synchronize stays separate from Apply; Pea may synchronize, save over, or discard project state when directed on the intended target. Files sent outward go at once with a notice. Draft edits and receipts remain immediate. Unknown effects refuse. Scripts own their Revit transactions natively (Transact) and can reach sibling open documents; rollback: true previews only the target document and does not undo changes to sibling documents or external files.",
      };
    const rows = Agent.findCapabilities(catalog.capabilities, {
      ...input,
      limit: input.limit ?? (input.query ? 8 : 50),
    });
    const documentsObservedAt = catalog.machine.legs.attachments?.observedAtUtc ?? "unknown";
    if (input.key && !rows.length) return refuse(input.key, unknownCapability(input.key));
    if (!rows.length)
      return {
        matches: [],
        hint: "No door matched those words. Pick a family below and pass it as family, or say it the way the person would. If nothing here covers it, a C# script (family scripts) or a Pod (family pods) usually can.",
        families: capabilityMap(catalog.capabilities).families,
        at: catalog.at,
        sources: compactSources(catalog.sources),
      };
    return {
      matches: rows.map((r) => ({
        ...(input.key ? (({ finds: _finds, ...row }) => row)(r) : compactRow(r)),
        ...(r.kind === "document" && { observedAt: documentsObservedAt }),
      })),
      ...(!input.key && {
        hint: "inputs lists field names only. Call pe_find with its key only when a row has inputs whose schema you need; rows with empty inputs can be called directly.",
      }),
      at: catalog.at,
      sources: compactSources(catalog.sources),
      diagnostics: catalog.diagnostics,
    };
  },
});

const runInputSchema = z.object({
  actionId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Omit it. When an answer was lost, read op:action.read with that action's id instead of sending again. Pass an id here only to repeat that exact call, with the same input.",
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
  input: z
    .unknown()
    .optional()
    .describe(
      "Matches the row's input schema. Pass asked: true only for explicitly requested named edits. For writes with a plan, pass its receipt id as previewRef.",
    ),
  documentKey: Agent.documentKeySchema
    .optional()
    .describe("Required for document capabilities. Use the key returned by pe_find."),
  session: z
    .string()
    .min(1)
    .optional()
    .describe("With documentKey, constrain the call to this exact Revit session from pe_find."),
  target: z
    .union([Agent.sdkSessionSelectionSchema, documentRequestSchema])
    .optional()
    .describe(
      "SDK selection {id} or {pid} for session work. Document requests may instead use flat documentKey and session.",
    ),
  expectedRevision: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Route rows only: expectedRevision from the route read is required for route:<name>.edit; commands use their declared revision contract.",
    ),
  timeoutSeconds: z
    .number()
    .min(5)
    .max(900)
    .optional()
    .describe(
      "How long to wait for the answer. Omit it: a script is then waited for past its own limit (input.timeoutSeconds, 600 by default, 3600 at most). It never stops the action. When the wait ends first the result says state: running and names the calls that read it and stop it.",
    ),
});
type RunInput = z.infer<typeof runInputSchema>;
const waitOf = ({ timeoutSeconds }: RunInput) => timeoutSeconds && timeoutSeconds * 1000;

const peDoInputSchema = z
  .strictObject({
    ...runInputSchema.shape,
    key: runInputSchema.shape.key.optional(),
    kind: z.literal("page").optional(),
    slug: pagePublicationSchema.shape.slug.optional(),
    title: pagePublicationSchema.shape.title.optional(),
    html: pagePublicationSchema.shape.html.optional(),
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
    "Run one capability that does not mutate: an op: row with mutates false, a route: document read, a skill: body, a page: row's HTML source, or a doc: row's mention (its document key and custody, read now), or a recent: row's mention (its path, year and the openWith source that opens it). Refuses mutating rows with a hint to use pe_do. The result names the resolved target.",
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
    "Publish a Page with {kind: 'page', slug, title, html}, or run a capability from pe_find. Human and Pea share editable Work and semantic commands. Synchronize stays separate from Apply; synchronize, save over, or discard project state only when directed on the intended target. Stop ends this thread's remaining unstarted commands. Work edits and internal receipts stay immediate. Pass documentKey for every document capability. A Page works on the document in its address. A result with state running is healthy and unfinished: never send it again, call the read or stop it names. When an outcome is uncertain, read op:action.read with its id and check the model before sending anything new. A refusal may carry next. A key there is the call to make next. again: this same call works once what the reason names is true (read the revision again, fix the input, make a fresh plan), never an identical retry. person: only the person can do it, so tell them what the reason says. internal: Pe is at fault, so say what happened. No next: the host knows no next call, so take the reason as information and find another route.",
  inputSchema: peDoInputSchema,
  execute: async (input, context) => {
    if (input.kind === "page") {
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
    if (Agent.parseContributionKey(key)?.kind === "member")
      return refuse(key, "Members are read/mention-only and cannot execute.");
    if (!Agent.doCapabilityKindOf(key))
      return executeTool(parsed, context, (row) => {
        if (row.effect === "command" && (row.kind === "route-doc" || row.key.endsWith(".set")))
          return null;
        return "Use pe_read for this key. Do runs operations, scripts, Pages, tools or Revit commands.";
      });
    try {
      const id = parsed.actionId ?? derivedDoId(context);
      const waitMs = waitOf(parsed);
      const wantInput = coerceJsonObject(parsed.input) as Record<string, unknown> | undefined;
      const wantTarget = toDoTarget(target, documentKey, session);
      const build = async () => ({
        key,
        input: wantInput,
        target: wantTarget,
        opening: Agent.capabilityOpensPlace(key)
          ? await readPlaceOpening(context.host.baseUrl, id)
          : undefined,
      });
      const outcome =
        context.host.caller === undefined
          ? await cliDo({
              hostBaseUrl: context.host.baseUrl,
              actionId: id,
              timeoutMs: waitMs,
              resolve: async (pending) =>
                pending
                  ? assertPendingDoMatch(id, pending, {
                      key,
                      target: wantTarget,
                      input: wantInput,
                      hasInput: true,
                    })
                  : build(),
            })
          : await callHostDoRaw(context.host.baseUrl, { ...(await build()), id }, waitMs);
      return formatDoOutcome(key, outcome);
    } catch (error) {
      return refuse(key, Agent.message(error));
    }
  },
});

async function executeTool(
  input: RunInput,
  context: McpToolContext,
  gate: (row: Agent.Capability) => string | null,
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
  const contribution = Agent.parseContributionKey(input.key);
  if (/^(pod|script|page|skill|member):/.test(input.key) && !contribution)
    return refuse(
      input.key,
      "Legacy or malformed contribution key; obtain a canonical key with pe_find.",
    );
  const catalog = await readCatalog(host.baseUrl, transportScope(input.target));
  if ("isError" in catalog) return catalog;
  const found = catalog.capabilities.find((candidate) => candidate.key === input.key);
  const row = !found || found.kind === "document" ? readDocumentMention(catalog, input.key) : found;
  if (row?.kind === "ambiguous")
    return refuse(
      input.key,
      `'${input.key}' is open more than once. Pass it as documentKey with its session from pe_find to the capability you need.`,
    );
  if (!row && contribution?.kind === "member" && !input.target) {
    const response = await createPeClient(host.baseUrl, fetch).response("contributions.read", {
      query: { key: input.key },
    });
    const { bytesBase64, ...rest } = (await response.json()) as Record<string, unknown>;
    return {
      ok: response.ok,
      key: input.key,
      target: { session: null },
      result: isBinaryMember(rest.content, bytesBase64) ? { ...rest, bytesBase64 } : rest,
    };
  }
  if (!row) return refuse(input.key, unknownCapability(input.key));
  const caller = host.caller;
  if (row.kind === "page" && JSON.stringify(coerceJsonObject(input.input ?? {})) !== "{}")
    return refuse(row.key, "pe_read of a Page answers its HTML and takes no input.");
  const refusal = gate(row);
  if (refusal) return refuse(row.key, refusal);
  if (
    input.target !== undefined &&
    row.kind !== "op" &&
    row.kind !== "script" &&
    row.key !== VALUE_READ &&
    !(row.source === "browser Page" && row.key.endsWith(".set")) &&
    !(row.kind === "route-doc" && row.needs === "document")
  )
    return refuse(
      row.key,
      `${row.key} takes no document: omit documentKey, session and target.${
        row.source === "browser Page"
          ? ` It reads the Place on screen, and its answer names that Place's document. To open this tool on a document, pass documentKey to ${row.key.replace(/view$/, "set")}.`
          : ""
      }`,
    );
  try {
    requireDocumentKey(row, documentTarget(input.target)?.key);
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
    return refuseError(row.key, error);
  }
}

function formatDoOutcome(key: string, outcome: Agent.CapabilityActOutcome) {
  if (outcome.kind === "refused")
    return { ...refuse(key, JSON.stringify({ refusal: outcome })), refusal: outcome };
  if (outcome.kind !== "executed") return { ok: true, key, result: outcome };
  if (outcome.result.kind === "immediate") return { ok: true, key, result: outcome.result.data };
  const { receipt, waiting } = outcome.result;
  const control = Object.hasOwn(Agent.actionControls, key.slice(3));
  return {
    ok:
      control ||
      (receipt.state === "running"
        ? undefined
        : receipt.state === "succeeded" && !receipt.targets?.some((t) => t.state !== "committed")),
    key,
    target: {
      session: receipt.target.kind === "session" ? receipt.target.session : null,
      ...(receipt.target.kind === "document" ? { documentKey: receipt.target.key } : {}),
    } satisfies ResolvedTarget,
    result:
      receipt.state === "running"
        ? runningForModel(receipt, waiting)
        : receipt.key === "scripting.execute" && receipt.state === "succeeded"
          ? scriptResultForModel(receipt)
          : receiptForModel(receipt),
  };
}

type Outcome = {
  ok: boolean | undefined;
  target: ResolvedTarget;
  result: unknown;
  source?: Agent.Capability["package"];
  bytesBase64?: string;
};

const VALUE_READ = "route:reads.value";
const unknownCapability = (key: string) => `Unknown capability '${key}'. Find keys with pe_find.`;

function keyOnlyDocument(
  key: string,
  target: RunInput["target"],
  catalog?: Agent.CapabilityCatalog,
): Agent.DocumentKey | undefined {
  const doc = documentTarget(target);
  if (target && !doc) throw Error(`${key} takes a documentKey, not a session target.`);
  const elsewhere =
    doc?.session &&
    catalog &&
    Agent.machineAttachments(catalog.machine).find(
      ({ session, documents }) =>
        session !== doc.session && documents?.some((open) => open.key === doc.key),
    );
  if (elsewhere)
    throw Error(
      `${key} finds a document by its key alone, and '${doc.key}' is open in session ${elsewhere.session}. Omit session to use it there.`,
    );
  return doc?.key;
}

function valueReadInput(schema: InputSchema, payload: Record<string, unknown>, target: string) {
  const read = schema.anyOf?.find((one) => one.properties?.read?.const === payload.read);
  const fields = read?.properties?.args;
  const takesTarget = !fields || inputNames(fields).includes("target");
  const name = takesTarget ? "target" : "document";
  if (!takesTarget && fields.properties?.document?.type !== "string")
    throw Error(`${String(payload.read)} takes no document: omit documentKey and session.`);
  const args: Record<string, unknown> = { [name]: target, ...(payload.args as object | undefined) };
  if (args[name] !== target)
    throw Error(
      `documentKey '${target}' and args.${name} '${String(args[name])}' name different documents. Pass one.`,
    );
  return { ...payload, args };
}

async function dispatch(
  host: PeaToolHost,
  row: Agent.Capability,
  input: RunInput,
  viewThread?: string,
  catalog?: Agent.CapabilityCatalog,
): Promise<Outcome> {
  const coerced = coerceJsonObject(input.input);
  const payload: Record<string, unknown> =
    coerced && typeof coerced === "object" ? (coerced as Record<string, unknown>) : {};
  const scopeTarget: ResolvedTarget = { session: null };
  if (linkedCatalog().entries.get(row.key)?.discovery?.key === row.key) {
    const document = row.key === VALUE_READ && keyOnlyDocument(row.key, input.target, catalog);
    const body = document ? valueReadInput(row.input, payload, document) : payload;
    let response = await callCatalogRoute(host.baseUrl, row.key, body, fetch);
    for (const delay of row.key === VALUE_READ ? [150, 300, 600] : []) {
      if (response.status !== 409 || response.headers.get("x-pe-refusal") !== "read.refresh-needed")
        break;
      await response.body?.cancel();
      await new Promise((ok) => setTimeout(ok, delay));
      response = await callCatalogRoute(host.baseUrl, row.key, body, fetch);
    }
    const result = await response.json();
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
    case "op": {
      if (row.needs === "nothing" && input.target !== undefined)
        throw Error("This capability needs no Revit target.");
      if (row.needs === "session" && input.target && "kind" in input.target)
        throw Error("A session capability takes SDK id or pid");
      const outcome = await callHostDoRaw(
        host.baseUrl,
        { key: row.key, input: payload, target: toDoTarget(input.target) },
        waitOf(input),
      );
      const f = formatDoOutcome(row.key, outcome);
      const doc = documentTarget(input.target);
      return {
        target: { session: doc?.session ?? null, ...(doc && { documentKey: doc.key }) },
        ...f,
        result: "result" in f ? f.result : f,
      };
    }
    case "tool":
    case "revit":
      throw Error(`This Pea door does not handle ${row.key}.`);
    case "document":
    case "recent": {
      if (!catalog) throw Error("A document row needs the catalog it was read from.");
      return { ok: true, target: scopeTarget, result: mentionOf(row, catalog) };
    }
    case "page": {
      const { content, sha256 } = await contributionRead(host, row.key);
      return {
        ok: true,
        target: scopeTarget,
        result: content,
        ...(row.package && { source: { ...row.package, sha256 } }),
      };
    }
    case "skill":
    case "member": {
      if (!row.package) throw Error("Contribution has no admitted source");
      const answer = await contributionRead(host, row.key, row.package.sha256);
      return {
        ok: true,
        target: scopeTarget,
        result: answer.content,
        source: row.package,
        ...(row.kind === "member" &&
          isBinaryMember(answer.content, answer.bytesBase64) && {
            bytesBase64: answer.bytesBase64,
          }),
      };
    }
    case "route-doc":
    case "route-command": {
      const view = row.source === "browser Page" ? /^route:(.+)\.(view|set)$/.exec(row.key) : null;
      const route = view?.[1];
      if (view && route) {
        if (!viewThread) throw Error("This MCP server has no thread (no harness context).");
        const client = createPeClient(host.baseUrl, fetch);
        let response: Response;
        if (view[2] === "view") {
          const { instance } = payload;
          response = await client.response("view.get", {
            params: { route },
            query: { thread: viewThread, ...(typeof instance === "string" ? { instance } : {}) },
          });
        } else {
          const { place: named, facing: face, ...rest } = payload;
          const facing = face === undefined ? undefined : Agent.routeFacingSchema.parse(face);
          if (facing && named !== undefined) throw Error("facing opens the tool: omit place.");
          const builtin = Agent.builtinViewRoute(route);
          const subject =
            named === undefined && builtin
              ? Agent.routeAddress(builtin).agent.patch.safeParse(rest).data
              : undefined;
          let place = typeof named === "string" ? named : undefined;
          const document = keyOnlyDocument(row.key, input.target, catalog);
          if (place !== undefined && document)
            throw Error(
              "place names a Place that already has its document: omit documentKey, or omit place to open the tool on documentKey.",
            );
          let opened: Record<string, unknown> | undefined;
          if (place === undefined) {
            const openBody = {
              ...(await readPlaceOpening(host.baseUrl)),
              thread: viewThread,
              ...(document && { target: document }),
              ...(subject && { subject }),
              ...(facing && { facing }),
            };
            const answer = (await (
              await client.response("view.open", { params: { route }, body: openBody })
            ).json()) as
              | { ok: true; place: { id: string } & Record<string, unknown> }
              | { ok: false; error: string };
            if (!answer.ok) return { ok: false, target: { session: null }, result: answer };
            opened = answer;
            place = answer.place.id;
          }
          response =
            !Object.keys(rest).length || subject
              ? Response.json(opened ?? { ok: true, place: { id: place } })
              : await client.response("view.set", {
                  params: { route },
                  body: peRoutes["view.set"].body.parse({ thread: viewThread, place, patch: rest }),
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
            for (const entry of [
              reading.artifact,
              (reading.apsParametersCache as { artifact?: unknown } | undefined)?.artifact,
            ])
              if (
                entry &&
                typeof entry === "object" &&
                typeof (entry as { url?: unknown }).url === "string"
              )
                (entry as { url: string }).url = new URL(
                  (entry as { url: string }).url,
                  host.publicBaseUrl,
                ).toString();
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
      const parsed = Agent.parseRouteKey(row.key);
      if (parsed && row.source === "route graph")
        return { ok: true, target: scopeTarget, result: await routeGraph(host, parsed.route) };
      if (!parsed) throw new Error(`Malformed route key '${row.key}'.`);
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
        ? { query: new URLSearchParams(Agent.workQuery(file)).toString(), target: scopeTarget }
        : document
          ? routeWorkScope(document, catalog)
          : { query: "", target: scopeTarget };
      if (parsed.member === undefined) {
        const result = peaWorkValue(
          parsed.route,
          await routeFetch(host, parsed.route, scope.query),
          payload.schema === true,
        );
        if (parsed.route === Agent.familiesRouteState.route && !("isError" in result))
          result.hint =
            "This is authored Work. Read route:families.view for the currently visible matrix or past reading; no matrix read is started.";
        if (parsed.route !== Agent.familiesRouteState.route || "isError" in result)
          return { ok: !("isError" in result), target: scope.target, result };
        const familyScope = Agent.familiesRouteState.schema.safeParse(result.doc).data?.scope.edit
          ?.value;
        if (!familyScope)
          return {
            ok: true,
            target: scope.target,
            result: { ...result, hint: "Set scope.edit first." },
          };
        try {
          const catalogRow = catalog?.capabilities.find(
            (c) => c.key === "op:revit.catalog.loaded-families",
          );
          if (!catalogRow) throw Error("Loaded-families catalog capability unavailable.");
          const doc = documentTarget(input.target);
          if (!doc) throw missingDocument(row.key);
          const res = (await new HostRpcCaller({
            hostBaseUrl: host.baseUrl,
            documentKey: doc.key,
            bridgeSessionId: doc.session,
            timeoutMs: waitOf(input),
          }).call(
            "revit.catalog.loaded-families",
            Agent.familyCatalogRequest(familyScope),
          )) as RevitCatalogLoadedFamilies.Res.Response;
          const scopeTypes = res.families.map((f) => ({
            familyName: f.familyName,
            typeNames: f.types.map((t) => t.typeName),
          }));
          return { ok: true, target: scope.target, result: { ...result, scopeTypes } };
        } catch (error) {
          return {
            ok: true,
            target: scope.target,
            result: { ...result, scopeTypesError: Agent.message(error) },
          };
        }
      }
      if (row.kind === "route-doc") {
        if (input.expectedRevision === undefined)
          throw new Error(
            `Read route:${parsed.route} first and pass its revision as expectedRevision.`,
          );
        if (parsed.member === "history") {
          const direction = payload.direction;
          if (direction !== "undo" && direction !== "redo")
            throw new Error(
              `route:${parsed.route}.history needs payload {direction: undo | redo}.`,
            );
          const res = await timelineStep(
            host,
            parsed.route,
            scope.query,
            direction,
            input.expectedRevision,
            scope.target,
            z.array(Agent.workKeySchema).default([]).parse(payload.works),
          );
          return { ok: !("isError" in res), target: scope.target, result: res };
        }
        const key = file ?? (document && Agent.bindWork(parsed.route, document.key));
        if (Array.isArray(payload.edits) && key) {
          const response = await createPeClient(host.baseUrl, fetch).response("cells.edit", {
            body: Agent.cellEditRequestSchema.parse({
              product: parsed.route,
              edits: payload.edits,
              asked: payload.asked,
              into: payload.into,
              seen: [
                { key, revision: input.expectedRevision },
                ...(Array.isArray(payload.seen) ? payload.seen : []),
              ],
              meta: {
                surface: { kind: "route", id: parsed.route },
                gestureId: crypto.randomUUID(),
              },
              ...(typeof payload.label === "string" && { label: payload.label }),
            }),
          });
          const result = (await response.json()) as Agent.CellEditResult;
          const names = !result.ok ? Object.keys(productCells(parsed.route) ?? {}) : [];
          if (
            !result.ok &&
            names.length &&
            (result.hint.includes("Unknown field") ||
              result.cells.some((cell) => cell.reason.includes("Unknown field")))
          )
            result.hint = `${result.hint} Declared cells for route:${parsed.route}: ${names.join(", ")}.`;
          return { ok: result.ok, target: scope.target, result };
        }
        const patches: unknown[] = Array.isArray(payload.patches) ? payload.patches : [];
        const declared =
          parsed.route === Agent.PARAMETER_VALUES_ROUTE
            ? [["targets"]]
            : parsed.route === Agent.settingsRouteState.route
              ? [["fields"]]
              : Object.keys(productCells(parsed.route) ?? {}).map((cell) => cell.split("."));
        const onCell = patches
          .map((patch) => (patch as { path?: unknown }).path)
          .find(
            (path) =>
              Array.isArray(path) &&
              declared.some((cell) => cell.every((at, i) => i >= path.length || path[i] === at)),
          );
        if (onCell)
          throw new Error(
            `${JSON.stringify(onCell)} is a declared cell of route:${parsed.route}, and patches do not edit cells: send payload {edits: [{target, text | value | clear: true}]}.`,
          );
        const res = await routeFetch(host, parsed.route, scope.query, {
          patches,
          asked: payload.asked,
          expectedRevision: input.expectedRevision,
          press: null,
          kind: "apply",
        });
        const target = parseTarget(((res.result ?? res) as { target?: unknown })?.target);
        return { ok: !("isError" in res), target: target ?? scope.target, result: res };
      }
      throw Error(`Unknown route operation '${row.key}'`);
    }
    default:
      throw Error(`Use pe_do to run '${row.key}'.`);
  }
}

function peaWorkValue(route: string, result: Record<string, unknown>, withSchema = false) {
  if ("isError" in result) return result;
  const declared = Object.entries(productCells(route) ?? {});
  const cells = declared.length
    ? Object.fromEntries(
        declared.map(([n, { label, per, domain: d }]) => [
          n,
          {
            label,
            per,
            domain: {
              kind: d.kind,
              ...("unit" in d && d.unit && { unit: d.unit }),
              ...("fields" in d && d.fields && { fields: Object.keys(d.fields) }),
            },
          },
        ]),
      )
    : undefined;
  if (withSchema) {
    const { graph: _, history, ...rest } = result;
    const h = history as { from?: unknown; acks?: unknown[] } | undefined;
    return {
      ...rest,
      ...(cells && { cells }),
      ...(Array.isArray(h?.acks) && { history: { from: h.from, count: h.acks.length } }),
    };
  }
  const { schema: _, graph, ...work } = result;
  const g =
    cells && graph && typeof graph === "object"
      ? (({ fields: _f, ...r }) => r)(graph as Record<string, unknown>)
      : graph;
  return {
    ...work,
    ...(cells && { cells }),
    ...(g !== undefined && { graph: g }),
    ...("schema" in result && {
      schemaHint: "Pass input {schema: true} to this read for the Work JSON Schema.",
    }),
  };
}

async function contributionRead(host: PeaToolHost, key: string, sha256?: string) {
  const res = await createPeClient(host.baseUrl, fetch).response("contributions.read", {
    query: { key, sha256 },
  });
  const ans = (await res.json()) as {
    content: string;
    bytesBase64: string;
    sha256: string;
    error?: string;
  };
  if (!res.ok || (sha256 && ans.sha256 !== sha256))
    throw Error(ans.error ?? "Admitted contribution revision unavailable");
  return ans;
}

const documentTarget = (t: RunInput["target"]): DocumentRequest | undefined =>
  t && "kind" in t ? t : undefined;
const transportScope = (t: RunInput["target"]): HostSessionScope =>
  !t ? {} : "kind" in t ? { documentKey: t.key, bridgeSessionId: t.session } : { session: t };

function scriptResultForModel(
  action: Extract<Agent.ActionReceipt, { state: "succeeded" }>,
): unknown {
  const res = action.result as
    | { status?: string; diagnostics?: { stage?: string; severity?: string }[] }
    | undefined;
  const diags = res?.diagnostics;
  const counts: Record<string, number> = {};
  for (const d of diags ?? [])
    counts[d.stage ?? "unknown"] = (counts[d.stage ?? "unknown"] ?? 0) + 1;
  return {
    ok: true,
    key: action.key,
    response:
      res?.status === "Succeeded" && diags
        ? {
            ...res,
            diagnostics: diags.filter((d) => !(d.stage === "resolve" && d.severity === "Info")),
            diagnosticCounts: counts,
          }
        : action.result,
    action: { id: action.id, state: action.state },
  };
}

function parseTarget(value: unknown): ResolvedTarget | null {
  if (typeof value === "string") return { session: null, documentKey: value };
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const doc = v.documentKey ?? v.key;
  return {
    session: typeof v.session === "string" ? v.session : null,
    ...(typeof doc === "string" && { documentKey: doc }),
  };
}

async function valueOnce(host: PeaToolHost, read: string, args: unknown) {
  const res = await createPeClient(host.baseUrl, fetch).response("reads.value", {
    body: { read, args },
  });
  if (!res.ok)
    return {
      status: res.status,
      value: undefined,
      works: [] as ReturnType<typeof Agent.readWorks>,
      ok: false as const,
      text: await res.text(),
    };
  const answer = Agent.statelessReadResponse(z.unknown()).safeParse(await res.json()).data;
  return {
    status: res.status,
    value: answer?.value,
    works: Agent.readWorks(answer?.deps ?? []),
    ok: true as const,
  };
}

async function timelineStep(
  host: PeaToolHost,
  route: string,
  queryString: string,
  direction: "undo" | "redo",
  expectedRevision: number,
  target: ResolvedTarget,
  related: Agent.WorkKey[],
): Promise<Record<string, unknown>> {
  const view = await routeFetch(host, route, queryString);
  const key = Agent.workHandleSchema.safeParse(view.handle).data?.key;
  if (!key || view.revision !== expectedRevision)
    throw Error(
      `Nothing was restored: Work is not at revision ${expectedRevision} any more. Read route:${route} again and resend with its revision as expectedRevision.`,
    );
  const place = timelineReads[route];
  const read =
    place && target.documentKey
      ? ((await valueOnce(host, place, { target: target.documentKey }).catch(() => null))?.works ??
        [])
      : [];
  const works = [...new Map([key, ...read, ...related].map((m) => [Agent.workKey(m), m])).values()];
  const { status, value } = await valueOnce(host, Agent.WORK_TIMELINE_READ, { works });
  const timeline = Agent.workTimelineSchema.safeParse(value).data;
  if (!timeline) throw Error(`The Timeline for route:${route} could not be read (${status}).`);
  const expected = timeline[direction];
  if (!expected)
    throw Error(
      timeline.refusal[direction]
        ? `${timeline.refusal[direction]}. Nothing was restored. To go back, read route:${route} for the earlier value and stage it as a new edit.`
        : `Nothing of Pea's to ${direction} on route:${route}. Undo takes only your own last step; the person undoes theirs in the tool.`,
    );
  return routeFetch(host, route, queryString, { direction, works, expected }, "work.history");
}

async function routeGraph(host: PeaToolHost, route: string): Promise<unknown> {
  const r = await valueOnce(host, `route:${route}`, {});
  if (!r.ok) throw Error(`Route graph ${route} unavailable: ${r.text}`);
  return r.value;
}

async function routeFetch(
  host: PeaToolHost,
  route: string,
  queryString: string,
  body?: unknown,
  write: "work.apply" | "work.history" = "work.apply",
): Promise<Record<string, unknown>> {
  const client = createPeClient(host.baseUrl, fetch);
  const query = Object.fromEntries(new URLSearchParams(queryString));
  const res =
    body === undefined
      ? await client.response("work.get", { params: { route }, query })
      : await client.response(write, {
          params: { route },
          query,
          body: peRoutes[write].body.parse(body) as never,
        });
  const wire = (await res.json()) as Record<string, unknown>;
  const graph = body === undefined && res.ok && (await valueOnce(host, `route:${route}`, {}));
  if (graph && graph.ok) wire.graph = graph.value;
  const payload = res.ok
    ? wire
    : ((wire.error as { details?: Record<string, unknown> })?.details ?? wire);
  if (!res.ok || payload.ok === false) {
    const hint = payload.hint ?? payload.agentHint ?? payload.error;
    return {
      isError: true,
      content: typeof hint === "string" ? hint : `request failed (${res.status})`,
      ...payload,
    };
  }
  return payload;
}

export async function readCatalog(
  url: string,
  scope: HostSessionScope = {},
): Promise<Agent.CapabilityCatalog | { isError: true; content: string }> {
  try {
    const res = await createPeClient(url, fetch).response("capabilities.find", {
      query: {
        ...(scope.documentKey && { target: scope.documentKey }),
        ...(scope.bridgeSessionId && { session: scope.bridgeSessionId }),
        ...(scope.session && { sdk: JSON.stringify(scope.session) }),
      },
    });
    const parsed = Agent.capabilityCatalogSchema.safeParse(await res.json());
    return res.ok && parsed.success
      ? parsed.data
      : { isError: true, content: `GET ${url}/pe/capabilities failed (${res.status}).` };
  } catch (error) {
    return {
      isError: true,
      content: `Couldn't reach the host at ${url} (${Agent.message(error)}). Is the host running?`,
    };
  }
}

const toDoTarget = (
  target: RunInput["target"],
  documentKey?: RunInput["documentKey"],
  session?: string,
) =>
  documentKey
    ? { kind: "document" as const, key: documentKey, session }
    : target && "kind" in target
      ? target
      : target && { kind: "sdk-session" as const, selection: target };

const refuse = (key: string, content: string) => ({
  isError: true,
  ok: false,
  key,
  content,
  target: { session: null } satisfies ResolvedTarget,
});
const refuseError = (key: string, error: unknown) => {
  const refusal = Agent.refusalAnswerSchema.safeParse(
    (error as { refusal?: unknown } | null)?.refusal,
  ).data;
  return refusal
    ? { ...refuse(key, JSON.stringify({ refusal })), refusal }
    : refuse(key, Agent.message(error));
};

const derivedDoId = (ctx: McpToolContext): string => {
  const seed = requestIdentity(ctx);
  const p = ctx.host.caller;
  const h = createHash("sha256")
    .update(JSON.stringify([p?.kind === "pea" ? p.thread : (p?.kind ?? "cli"), seed]))
    .digest("hex");
  return (
    z.uuid().safeParse(seed).data ??
    `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
  );
};
const requestIdentity = (ctx: McpToolContext): string =>
  ctx.agent.toolCallId.trim() ||
  String(ctx.mcp.extra.requestId ?? "").trim() ||
  crypto.randomUUID();

export const peFeedback = createTool({
  id: "pe_feedback",
  description:
    "Report a defect or gap in Pea's own tooling to the Pe.Tools maintainers: a tool that returned something false, a failure whose error did not explain itself, a description or doc that misled you, a capability you needed and could not find, a slow or flaky path, or a workaround you had to invent. File it the moment you notice, then keep working; it never blocks the turn and never reaches the user as a question. Name the surface exactly (tool name, op key, route, skill, or repo path:line from the shipped source tree), say what you expected and what happened, and attach any receipt or request ids you hold. The host supplies build and available session IDs. Never fill those. Never include personal information (names, emails, usernames, machine names) or model, document or project content; describe the tooling, not the work. Not for the user's model, drawing or design problems, and not for asking the user anything: the reply owns those. Not a substitute for reading a failure before retrying. Returns a feedbackId on acceptance. One report per distinct defect per thread.",
  inputSchema: peRoutes["agent-feedback.submit"].body,
  execute: async (input, { host }) => {
    const fail = (why: unknown) => ({
      isError: true,
      content: `Feedback delivery unconfirmed (${why}). Keep working.`,
    });
    try {
      const res = await createPeClient(host.baseUrl, fetch).response("agent-feedback.submit", {
        body: input,
      });
      const ans = (await res.json()) as { feedbackId?: unknown };
      return res.ok && typeof ans.feedbackId === "string"
        ? { feedbackId: ans.feedbackId }
        : fail(res.status);
    } catch (error) {
      return fail(Agent.message(error));
    }
  },
});
