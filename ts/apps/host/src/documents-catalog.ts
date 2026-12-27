import * as Agent from "@pe/host-contracts/agent";
import { z } from "zod";
import { recentsSource } from "./catalog/capability-readings.ts";

export const CLOUD_DOCUMENTS_SEARCH_ENABLED = false;

const isCloudDocumentsSearchEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
) => CLOUD_DOCUMENTS_SEARCH_ENABLED || env.PE_CLOUD_DOCUMENTS_SEARCH === "1";

const CLOUD_CACHE_TTL_MS = 5 * 60_000;

const cloudEntrySchema = z.object({
  kind: z.string(),
  name: z.string().min(1),
  path: z.string(),
  selector: z.string().nullable().optional(),
  exactSource: z.string().nullable().optional(),
});

const cloudEnvelopeSchema = z.object({
  result: z
    .object({
      entries: z.array(cloudEntrySchema).optional(),
    })
    .optional(),
});

type Documents = z.infer<typeof Agent.composerDocumentsResponseSchema>;
type ComposerDocument = Documents["documents"][number];
type CloudEntry = z.infer<typeof cloudEntrySchema>;

const escapeMarkdownLabel = (value: string) =>
  value.replace(/[\\[\]*_~`<>]/g, (char) => `\\${char}`);

const encodeReferenceDestination = (value: string) =>
  encodeURI(value).replaceAll("(", "%28").replaceAll(")", "%29");

const formatDocumentReference = (
  source: ComposerDocument["source"],
  title: string,
  selector: string,
) => `[${escapeMarkdownLabel(title)}](pe-doc:${source}:${encodeReferenceDestination(selector)})`;

const samePath = (value: string) => value.replace(/\//g, "\\").replace(/[{}]/g, "").toLowerCase();

function cloudIdentity(value: {
  path?: string | null;
  region?: string | null;
  projectGuid?: string | null;
  modelGuid?: string | null;
}): string | null {
  const match = /^cld:\/\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(value.path ?? "");
  const guid = (segment: string | undefined) => segment?.match(/^\{([^}]+)\}/)?.[1] ?? segment;
  const region = value.region ?? match?.[1];
  const project = value.projectGuid ?? guid(match?.[2]);
  const model = value.modelGuid ?? guid(match?.[3]);
  return region && project && model
    ? `${region.toLowerCase()}/${project.toLowerCase()}/${model.toLowerCase()}`
    : null;
}

const recentSelectorOf = (recent: Agent.CapabilityRecent): string =>
  !recent.isCloud
    ? recent.path
    : recent.region && recent.projectGuid && recent.modelGuid
      ? `cld://${recent.region}/{${recent.projectGuid}}p/{${recent.modelGuid}}${encodeURIComponent(recent.title)}.rvt`
      : recent.path.startsWith("cld:")
        ? recent.path
        : `recent:${recent.title}`;

function activeCloudSessionSelector(
  machine: Agent.Machine,
): { readonly key: string; readonly sessionId?: string; readonly pid?: number } | null {
  for (const session of machine.revit.sessions ?? []) {
    if (session.row.case === "observed-active") {
      return { key: `pid:${session.row.process.pid}`, pid: session.row.process.pid };
    }
    if (session.row.case === "controlled-active") {
      return { key: `id:${session.row.id}`, sessionId: session.row.id };
    }
  }
  return null;
}

export interface DocumentsCatalogOptions {
  readonly machine: () => Agent.Machine;
  readonly readRecents: () => Promise<unknown>;
  readonly readCloudSearch?: (selector: {
    readonly sessionId?: string;
    readonly pid?: number;
  }) => Promise<unknown>;
  readonly cloudSearchEnabled?: () => boolean;
  readonly now?: () => number;
}

export function createDocumentsCatalog(options: DocumentsCatalogOptions) {
  const recents = recentsSource(options.readRecents);
  const cloudEnabled = options.cloudSearchEnabled ?? isCloudDocumentsSearchEnabled;
  const now = options.now ?? (() => Date.now());

  let cloudCache: {
    readonly sessionKey: string;
    readonly entries: readonly CloudEntry[];
    readonly fetchedAt: number;
    readonly failed: boolean;
  } | null = null;
  let cloudFlight: { readonly sessionKey: string; readonly promise: Promise<void> } | null = null;

  const ensureCloud = (
    machine: Agent.Machine,
  ): {
    readonly entries: readonly CloudEntry[];
    readonly status: Documents["cloudStatus"];
  } => {
    if (!cloudEnabled() || !options.readCloudSearch) {
      return { entries: [], status: "disabled" };
    }
    const target = activeCloudSessionSelector(machine);
    if (!target) {
      cloudCache = null;
      return { entries: [], status: "needs-revit" };
    }
    if (
      cloudCache &&
      cloudCache.sessionKey === target.key &&
      now() - cloudCache.fetchedAt < CLOUD_CACHE_TTL_MS
    ) {
      return {
        entries: cloudCache.entries,
        status: cloudCache.failed ? "error" : "ready",
      };
    }
    if (!cloudFlight || cloudFlight.sessionKey !== target.key) {
      const readCloudSearch = options.readCloudSearch;
      const sessionKey = target.key;
      const promise = readCloudSearch(target)
        .then((raw) => {
          const parsed = cloudEnvelopeSchema.parse(raw);
          const entries = (parsed.result?.entries ?? []).filter((entry) => entry.kind === "model");
          cloudCache = { sessionKey, entries, fetchedAt: now(), failed: false };
        })
        .catch(() => {
          cloudCache = { sessionKey, entries: [], fetchedAt: now(), failed: true };
        })
        .finally(() => {
          if (cloudFlight?.sessionKey === sessionKey) cloudFlight = null;
        });
      cloudFlight = { sessionKey, promise };
    }
    return {
      entries: cloudCache?.sessionKey === target.key ? cloudCache.entries : [],
      status: "loading",
    };
  };

  return {
    async list(): Promise<Documents> {
      const machine = options.machine();
      const recentResult = await recents();
      const documents: ComposerDocument[] = [];
      const seenPaths = new Set<string>();
      const seenCloudIds = new Set<string>();
      const seenIds = new Set<string>();

      for (const session of machine.revit.sessions ?? []) {
        const year = session.row.year;
        const sessionLabel = `Revit ${year}`;
        const attachedDocs = session.attachment?.documents ?? [];
        for (const doc of attachedDocs) {
          if (!doc.key || seenIds.has(`open:${doc.key}`)) continue;
          const matchingHeld = (session.documents ?? []).find(
            (held) =>
              (held.path && doc.address && samePath(held.path) === samePath(doc.address)) ||
              held.title === doc.title,
          );
          const cloudId = cloudIdentity({
            path: doc.address ?? matchingHeld?.path,
            region: matchingHeld && "region" in matchingHeld ? matchingHeld.region : null,
            projectGuid:
              matchingHeld && "projectGuid" in matchingHeld ? matchingHeld.projectGuid : null,
            modelGuid: matchingHeld && "modelGuid" in matchingHeld ? matchingHeld.modelGuid : null,
          });
          if (doc.address) seenPaths.add(samePath(doc.address));
          if (matchingHeld?.path) seenPaths.add(samePath(matchingHeld.path));
          if (cloudId) seenCloudIds.add(cloudId);
          seenIds.add(`open:${doc.key}`);
          documents.push({
            id: `open:${doc.key}`,
            title: doc.title,
            source: "open",
            cloud: matchingHeld?.persistence === "cloud" || cloudId !== null,
            year,
            path: doc.address ?? matchingHeld?.path ?? doc.title,
            selector: doc.key,
            reference: formatDocumentReference("open", doc.title, doc.key),
            isActive: doc.isActive,
            isFamily: doc.isFamilyDocument,
            session: sessionLabel,
          });
        }
      }

      for (const attachment of machine.revit.unclassifiedAttachments) {
        for (const doc of attachment.documents ?? []) {
          if (!doc.key || seenIds.has(`open:${doc.key}`)) continue;
          const cloudId = cloudIdentity({ path: doc.address });
          if (doc.address) seenPaths.add(samePath(doc.address));
          if (cloudId) seenCloudIds.add(cloudId);
          seenIds.add(`open:${doc.key}`);
          documents.push({
            id: `open:${doc.key}`,
            title: doc.title,
            source: "open",
            cloud: cloudId !== null,
            year: null,
            path: doc.address ?? doc.title,
            selector: doc.key,
            reference: formatDocumentReference("open", doc.title, doc.key),
            isActive: doc.isActive,
            isFamily: doc.isFamilyDocument,
          });
        }
      }

      const sortedRecents = [...recentResult.recents].sort(
        (a, b) => a.rank - b.rank || b.year - a.year,
      );
      for (const recent of sortedRecents) {
        if (/\.rte$/i.test(recent.path)) continue;
        const selector = recentSelectorOf(recent);
        const cloudId = recent.isCloud ? cloudIdentity(recent) : null;
        const pathNorm = samePath(recent.path);
        const id = `recent:${cloudId ?? pathNorm}`;
        if (seenPaths.has(pathNorm) || (cloudId && seenCloudIds.has(cloudId)) || seenIds.has(id)) {
          continue;
        }
        seenPaths.add(pathNorm);
        if (cloudId) seenCloudIds.add(cloudId);
        seenIds.add(id);
        documents.push({
          id,
          title: recent.title,
          source: "recent",
          cloud: recent.isCloud,
          year: recent.savedYear ?? recent.year,
          path: recent.path,
          selector,
          reference: formatDocumentReference("recent", recent.title, selector),
          isFamily: /\.rfa$/i.test(recent.path),
        });
      }

      const cloud = ensureCloud(machine);
      for (const entry of cloud.entries) {
        const selector = entry.exactSource ?? entry.selector ?? entry.path;
        if (!selector) continue;
        const cloudId = cloudIdentity({ path: entry.exactSource });
        const id = `cloud:${cloudId ?? samePath(entry.path)}`;
        if ((cloudId && seenCloudIds.has(cloudId)) || seenIds.has(id)) continue;
        if (cloudId) seenCloudIds.add(cloudId);
        seenIds.add(id);
        documents.push({
          id,
          title: entry.name.replace(/\.rvt$/i, ""),
          source: "cloud",
          cloud: true,
          year: null,
          path: entry.path,
          selector,
          reference: formatDocumentReference("cloud", entry.name, selector),
        });
      }

      return { documents, cloudStatus: cloud.status };
    },
    async waitForCloud(): Promise<void> {
      await cloudFlight?.promise;
    },
  };
}
