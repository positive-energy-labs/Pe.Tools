import * as Agent from "@pe/host-contracts/agent";
import { z } from "zod";
import { recentsSource } from "./catalog/capability-readings.ts";
import type { DesktopHostConfigValue } from "./desktop-config.ts";
import {
  findPeProduct,
  PE_TOOLS_PRODUCT_ID,
  pinRefusal,
  type RevitOperatorClient,
} from "./local/revit-transport.ts";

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
type ComposerDocument = Agent.ComposerDocument;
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

function activeCloudSessionSelector(
  machine: Agent.Machine,
): { readonly key: string; readonly sessionId?: string; readonly pid?: number } | null {
  for (const session of machine.revit.sessions ?? []) {
    if (session.row.state === "stopped" || session.row.state === "failed") continue;
    if (session.row.custody === "observed" && session.row.process) {
      return { key: `pid:${session.row.process.pid}`, pid: session.row.process.pid };
    }
    if (session.row.custody === "controlled") {
      return { key: `id:${session.row.launchId}`, sessionId: session.row.launchId };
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
  readonly now?: () => number;
}

export function createOperatorCloudSearch(
  operator: RevitOperatorClient["Service"],
  hostConfig: DesktopHostConfigValue,
): NonNullable<DocumentsCatalogOptions["readCloudSearch"]> {
  return async (selector) => {
    const sessions = await operator.listSessions();
    const match = sessions.find((s) =>
      selector.sessionId
        ? s.launchId === selector.sessionId
        : selector.pid
          ? s.process?.pid === selector.pid
          : false,
    );
    const pinned = match && pinRefusal(hostConfig, match.launchId);
    if (pinned) throw Error(pinned);
    const pipeName = match ? findPeProduct(match)?.pipeName : null;
    if (!pipeName) return { result: { entries: [] } };
    const pipe = operator.forPipe(pipeName, PE_TOOLS_PRODUCT_ID);
    const recent = await pipe.listCloudRecent();
    const regionByProject = new Map(
      recent.entries
        .filter((entry) => entry.projectGuid && entry.region)
        .map((entry) => [entry.projectGuid!, entry.region!]),
    );
    const projectIds = [
      ...new Set(recent.entries.map((entry) => entry.projectGuid).filter(Boolean)),
    ];
    const searched = await Promise.all(
      projectIds.map((projectId) =>
        pipe
          .searchCloud({ projectId, fileExtension: ".rvt" })
          .then((result) => result.entries)
          .catch(() => []),
      ),
    );
    const flat = searched.flat();
    if (flat.length > 0) {
      return {
        result: {
          entries: flat.map((entry) => {
            const cloudRegion =
              (entry as { readonly cloudRegion?: string | null; readonly region?: string | null })
                .cloudRegion ??
              (entry as { readonly region?: string | null }).region ??
              (entry.projectGuid ? regionByProject.get(entry.projectGuid) : undefined) ??
              "US";
            return {
              kind: "model",
              name: entry.displayName,
              path: entry.folderPath
                ? `${entry.folderPath}/${entry.displayName}`
                : entry.displayName,
              selector: entry.modelGuid ?? entry.itemId,
              exactSource:
                entry.projectGuid && entry.modelGuid
                  ? `cld://${cloudRegion}/{${entry.projectGuid}}p/{${entry.modelGuid}}${encodeURIComponent(entry.displayName)}`
                  : null,
            };
          }),
        },
      };
    }
    return {
      result: {
        entries: recent.entries.map((entry) => ({
          kind: "model",
          name: entry.title ?? entry.modelGuid,
          path: entry.localPath,
          selector: entry.modelGuid,
          exactSource: entry.localPath,
        })),
      },
    };
  };
}

export function createDocumentsCatalog(options: DocumentsCatalogOptions) {
  const recents = recentsSource(options.readRecents);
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
    if (!options.readCloudSearch) {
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
        const year = session.row.revitMajorYear;
        const sessionLabel = `Revit ${year}`;
        const attachedDocs = session.attachment?.documents ?? [];
        for (const doc of attachedDocs) {
          if (!doc.key || seenIds.has(`open:${doc.key}`)) continue;
          const matchingHeld = (session.documents ?? []).find(
            (held) =>
              (held.key.modelPath &&
                doc.address &&
                Agent.modelPathKey(held.key.modelPath) === Agent.modelPathKey(doc.address)) ||
              held.key.title === doc.title,
          );
          const cloudId = Agent.cloudIdentity({
            path: doc.address ?? matchingHeld?.key.modelPath,
            projectGuid: matchingHeld?.key.cloudProjectGuid ?? null,
            modelGuid: matchingHeld?.key.cloudModelGuid ?? null,
          });
          if (doc.address) seenPaths.add(Agent.modelPathKey(doc.address));
          if (matchingHeld?.key.modelPath)
            seenPaths.add(Agent.modelPathKey(matchingHeld.key.modelPath));
          if (cloudId) seenCloudIds.add(cloudId);
          seenIds.add(`open:${doc.key}`);
          documents.push({
            id: `open:${doc.key}`,
            title: doc.title,
            source: "open",
            cloud: Boolean(matchingHeld?.key.cloudModelGuid) || cloudId !== null,
            year,
            path: doc.address ?? matchingHeld?.key.modelPath ?? doc.title,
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
          const cloudId = Agent.cloudIdentity({ path: doc.address });
          if (doc.address) seenPaths.add(Agent.modelPathKey(doc.address));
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

      for (const recent of Agent.recentModels(recentResult.recents, seenPaths, seenCloudIds)) {
        documents.push({
          ...recent,
          source: "recent",
          reference: formatDocumentReference("recent", recent.title, recent.selector),
          isFamily: /\.rfa$/i.test(recent.path),
        });
      }

      const cloud = ensureCloud(machine);
      for (const entry of cloud.entries) {
        const selector = entry.exactSource ?? entry.selector ?? entry.path;
        if (!selector) continue;
        const cloudId = Agent.cloudIdentity({ path: selector });
        const id = `cloud:${cloudId ?? Agent.modelPathKey(entry.path)}`;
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
