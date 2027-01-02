import {
  capabilityCatalogSchema,
  message,
  documentRows,
  inventoryKnown,
  machineAttachments,
  recentKey,
  parseContributionKey,
} from "@pe/host-contracts/agent";
import { createPeClient, peRoutes } from "@pe/product-catalog/catalog";
import { contextFetch as fetch } from "@pe/runtime/context";
import { z } from "zod";
import { createTool, type PeaToolHost } from "../shared/tool.ts";
import { revitDocsSchema, revitDocs } from "../shared/revit-docs.ts";
import { readSpill, spillOwner } from "../shared/spill.ts";
import { index, readCard, searchIndex } from "./search.ts";

const str = z.string().trim().min(1);
const FIRM_SKILLS_LIMIT = 20;
const FIRM_SKILL_DESC_LIMIT = 250;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, FIRM_SKILL_DESC_LIMIT);

function firmSkillsSummary(
  capabilities: readonly z.infer<typeof capabilityCatalogSchema>["capabilities"][number][],
  sources: z.infer<typeof capabilityCatalogSchema>["sources"],
) {
  const all = capabilities
    .filter((r) => r.kind === "skill" && r.home === "firm")
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((r) => ({
      card: r.key,
      description: oneLine(r.description),
    }));
  const firmSkills = all.slice(0, FIRM_SKILLS_LIMIT);
  const notices: string[] = [];
  if (sources.firm?.state === "unknown")
    notices.push(
      firmSkills.length
        ? `Firm rules could not be refreshed (${sources.firm.reason}); showing the last ones read, which may be out of date. Call find() again before writing values; if the firm folder is still unreachable, tell the person.`
        : `Firm rules could not be read (${sources.firm.reason}). Call find() again before writing values; if they are still missing, tell the person.`,
    );
  if (all.length > FIRM_SKILLS_LIMIT)
    notices.push(
      `Showing ${FIRM_SKILLS_LIMIT} of ${all.length} firm skills; search find({query}) for the rest.`,
    );
  return {
    firmSkills,
    ...(notices.length ? { firmSkillsNotice: notices.join(" ") } : {}),
  };
}
export async function request(
  host: PeaToolHost,
  path: string,
  input?: unknown,
  method: "POST" | "PUT" = "POST",
) {
  const response = await fetch(host.baseUrl + path, {
    signal: host.signal,
    ...(input !== undefined && {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
  });
  const raw = await response.text();
  if (!response.ok) return { isError: true, content: raw || `HTTP ${response.status}` } as const;
  const body: unknown = JSON.parse(raw);
  return { isError: false, body } as const;
}

export const find = createTool({
  id: "find",
  description:
    "No arguments shows this machine, Revit sessions, open documents, firm skills and the family map. Query coworker words for built-ins and Pods. Read a card by name or symbol ID, source by file:line, or revitDocs by query or URL.",
  inputSchema: z
    .strictObject({
      query: str.optional(),
      card: str.optional(),
      source: str.optional(),
      revitDocs: revitDocsSchema.optional(),
    })
    .refine((v) => Object.keys(v).length <= 1, "Choose one zoom level"),
  execute: async ({ query, card, source, revitDocs: docs }, { host }) => {
    if (docs) return revitDocs(docs);
    if (card && parseContributionKey(card)) {
      const answer = await request(host, "/pe/contributions?key=" + encodeURIComponent(card));
      if (answer.isError) return answer;
      const { bytesBase64, ...value } = z
        .looseObject({ content: z.unknown(), bytesBase64: z.string().optional() })
        .parse(answer.body);
      return typeof value.content === "string" &&
        (!bytesBase64 || Buffer.from(value.content).toString("base64") === bytesBase64)
        ? value
        : answer.body;
    }
    if (card) return readCard(card);
    if (source) {
      const result = await request(host, "/runs/source?ref=" + encodeURIComponent(source));
      if (result.isError) return result;
      const slice = z
        .object({ commit: z.string(), source: z.string(), path: z.string(), start: z.number() })
        .parse(result.body);
      if (slice.commit !== index.commit)
        throw Error("Host source and API index commits differ. Update Pea and Host together.");
      return slice;
    }
    const result = await request(host, "/pe/capabilities");
    if (result.isError)
      return query ? { ...searchIndex(query), podsUnavailable: result.content } : result;
    const { machine, capabilities, sources, recents } = capabilityCatalogSchema.parse(result.body);
    if (!query)
      return {
        machine: {
          host: machine.host,
          years: machine.revit.years,
          sessions: machine.revit.sessions?.map(({ row }) => row) ?? null,
          inventoryKnown: inventoryKnown(machine),
          attachments: machineAttachments(machine).map(
            ({ documents: _documents, ...rest }) => rest,
          ),
          documents: documentRows({ machine }).map(({ key, title, description }) => ({
            key,
            title,
            description,
          })),
          recent: recents?.slice(0, 5).map((r) => ({ key: recentKey(r), title: r.title })),
        },
        ...firmSkillsSummary(capabilities, sources),
        map: index.mapText,
        commit: index.commit,
      };
    const pods = capabilities
      .filter((r) => (r.package && r.package.id !== "product") || r.home)
      .map((r) => ({
        id: r.key,
        name: r.title,
        summary: r.description,
        finds: r.finds,
        source: r.source,
      }));
    return { ...searchIndex(query, pods), sources };
  },
});

export const run = createTool({
  id: "run",
  description:
    "Execute TS (export default input => ...) or Revit C# source, or call an indexed member with input. Defaults to read. Preview rolls back. Commit writes. Returns the Host run receipt.",
  inputSchema: z
    .strictObject({
      cancel: str.regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
      status: str.regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
      list: z.literal(true).optional(),
      source: z.string().min(1).optional(),
      member: str.optional(),
      language: z.enum(["ts", "cs"]).optional(),
      input: z.unknown().optional(),
      mode: z.enum(["read", "preview", "commit"]).optional(),
      allowIrreversible: z.boolean().optional(),
      optIn: z.array(str).optional(),
      documentKey: str.optional(),
      sessionId: str.optional(),
      timeoutMs: z.int().positive().max(600000).optional(),
      expectedFence: z.record(z.string(), z.unknown()).optional(),
    })
    .refine(
      (v) =>
        v.cancel || v.status || v.list ? Object.keys(v).length === 1 : !!v.source !== !!v.member,
      "Supply source, member, list, status or cancel",
    ),
  execute: async (input, { host }) => {
    if (input.cancel || input.status || input.list) {
      const result = input.cancel
        ? await request(host, "/runs/" + input.cancel + "/cancel", {})
        : await request(host, input.status ? "/runs/" + input.status : "/runs");
      return result.isError ? result : result.body;
    }
    const result = await request(host, "/runs", {
      ...input,
      language: input.language ?? (input.member?.startsWith("cs:") ? "cs" : "ts"),
    });
    if (result.isError) return result;
    const receipt = z.looseObject({ runId: str, status: str }).parse(result.body);
    return ["succeeded", "running"].includes(receipt.status)
      ? receipt
      : { isError: true, content: JSON.stringify(receipt) };
  },
});

const opt = str.optional(),
  size = z.int().positive().optional();
export const look = createTool({
  id: "look",
  description:
    'See a revit-view by documentKey (optional viewName or viewId), page by URL, image or PDF by path and page number, window by pid, hwndHex, title or processName, or a spilled tool result by kind "spill" and spillId (with offset, limit, or match).',
  inputSchema: z.strictObject({
    kind: z.enum(["revit-view", "page", "image", "pdf", "window", "spill"]),
    runId: opt,
    documentKey: opt,
    viewName: opt,
    viewId: size,
    sessionId: opt,
    modelBounds: z
      .object({
        minX: z.number(),
        minY: z.number(),
        maxX: z.number(),
        maxY: z.number(),
        units: z.literal("ft"),
      })
      .optional(),
    revision: opt,
    url: opt,
    width: size,
    height: size,
    fullPage: z.boolean().optional(),
    title: opt,
    path: opt,
    sourceLabel: opt,
    page: size,
    dpi: size,
    pid: size,
    hwndHex: opt,
    processName: opt,
    preferWgc: z.boolean().optional(),
    spillId: opt,
    offset: z.int().nonnegative().optional(),
    limit: size,
    match: opt,
  }),
  execute: async (input, { host }) => {
    if (input.kind === "spill") {
      if (!input.spillId)
        return { isError: true, content: "Supply spillId to read a spilled tool result." };
      return readSpill({
        id: input.spillId,
        offset: input.offset,
        limit: input.limit,
        match: input.match,
        owner: spillOwner(host.caller),
      });
    }
    const result = await request(host, "/evidence/look", input);
    if (result.isError) return result;
    const evidence = z
      .looseObject({ id: str, mimeType: z.string().startsWith("image/") })
      .parse(result.body);
    const image = await fetch(host.baseUrl + "/evidence/" + encodeURIComponent(evidence.id), {
      signal: host.signal,
    });
    if (!image.ok) return { isError: true, content: await image.text() };
    return {
      text: JSON.stringify(evidence),
      mediaType: evidence.mimeType,
      data: Buffer.from(await image.arrayBuffer()).toString("base64"),
    };
  },
});
export const peFeedback = createTool({
  id: "pe_feedback",
  description:
    "Report a Pea defect even when run fails. Include expected and actual behavior. Omit personal and project data.",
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
      return fail(message(error));
    }
  },
});
