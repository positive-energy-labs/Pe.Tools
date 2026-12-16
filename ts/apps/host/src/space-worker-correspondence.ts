/**
 * Pure correspondence gate and experiment switch for the J6 saved-model Space worker.
 * Mirrors C# `SavedFileWorkerEligibility` + `WorkerCorrespondence` without Revit dependencies.
 */
import { canonicalRouteInput, type DocumentBasisRef } from "@pe/host-contracts/agent";
import type { SpaceCapture } from "@pe/host-core";
import type { Effect } from "effect";

export const SPACE_WORKER_EXPERIMENT_ENV = "PE_EXPERIMENT_SPACE_WORKER";

/** Experiment switch: strictly off by default; requires explicit `1` or `true`. */
export const isSpaceWorkerExperimentEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => {
  const value = env[SPACE_WORKER_EXPERIMENT_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
};

type SpaceLinkState = "loaded" | "unloaded" | "unavailable";

export interface SpaceLinkFingerprint {
  readonly linkUniqueId: string;
  readonly state: SpaceLinkState;
  readonly linkDocumentVersionGuid: string | null;
  readonly toHost: readonly number[];
  readonly openWorksets: string;
  readonly elementsFingerprintSha256?: string | null;
}

export interface SpaceAcquisitionFingerprint {
  readonly basis: DocumentBasisRef;
  readonly documentVersionGuid: string | null;
  readonly elementsFingerprintSha256: string;
  readonly elementCount: number;
  readonly links: ReadonlyArray<SpaceLinkFingerprint>;
  readonly openWorksets: string;
  readonly isModified?: boolean;
  readonly isModelInCloud?: boolean;
  readonly isWorkshared?: boolean;
  readonly revitVersion?: number;
  readonly copyPath: string | null;
}

export interface PrimaryChangeCheck {
  readonly complete: boolean;
  readonly intersectingChange: boolean;
  readonly copyBasis: DocumentBasisRef;
  readonly currentBasis: DocumentBasisRef;
  readonly intersectingElementIds?: ReadonlyArray<number>;
  readonly reason?: string | null;
}

type WorkerCorrespondenceGapCode =
  | "primary-refused-unsaved"
  | "primary-refused-cloud"
  | "primary-refused-no-saved-file"
  | "worker-basis-missing"
  | "worker-basis-spoofed"
  | "document-version-mismatch"
  | "element-fingerprint-mismatch"
  | "workset-mismatch"
  | "link-set-mismatch"
  | "link-state-mismatch"
  | "link-document-version-mismatch"
  | "link-transform-mismatch"
  | "link-workset-mismatch"
  | "link-element-fingerprint-mismatch"
  | "primary-changed-since-copy";

export type SpaceWorkerCorrespondence =
  | {
      readonly kind: "match";
      readonly evaluatedAt: string;
      readonly primaryBasis: DocumentBasisRef;
      readonly workerBasis: DocumentBasisRef;
    }
  | {
      readonly kind: "gap";
      readonly code: WorkerCorrespondenceGapCode;
      readonly reason: string;
      readonly evaluatedAt: string;
      readonly primaryBasis: DocumentBasisRef;
      readonly workerBasis: DocumentBasisRef | null;
      readonly mismatchedLinkUniqueIds: ReadonlyArray<string>;
    };

const TRANSFORM_TOLERANCE = 1e-9;

export const sameDocumentBasis = (a: DocumentBasisRef, b: DocumentBasisRef): boolean =>
  canonicalRouteInput(a) === canonicalRouteInput(b);

export const hasValidDocumentBasis = (
  basis: DocumentBasisRef | null | undefined,
): basis is DocumentBasisRef =>
  Boolean(
    basis &&
    basis.key &&
    basis.source &&
    basis.fence?.incarnationId &&
    basis.fence?.openId &&
    Number.isInteger(basis.revision) &&
    basis.revision >= 0,
  );

const sameTransform = (a: readonly number[], b: readonly number[]): boolean => {
  if (a.length !== 16 || b.length !== 16) return false;
  for (let i = 0; i < 16; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (Math.abs(x - y) > TRANSFORM_TOLERANCE) return false;
  }
  return true;
};

/** Pure primary eligibility refusal check (mirrors C# `SavedFileWorkerEligibility`). */
export function checkPrimaryWorkerEligibility(
  primary: SpaceAcquisitionFingerprint,
  evaluatedAt: string,
): Extract<SpaceWorkerCorrespondence, { readonly kind: "gap" }> | null {
  const gap = (
    code: WorkerCorrespondenceGapCode,
    reason: string,
  ): Extract<SpaceWorkerCorrespondence, { readonly kind: "gap" }> => ({
    kind: "gap",
    code,
    reason,
    evaluatedAt,
    primaryBasis: primary.basis,
    workerBasis: null,
    mismatchedLinkUniqueIds: [],
  });
  if (primary.isModified)
    return gap("primary-refused-unsaved", "Reading unsaved changes in this instance.");
  if (primary.isModelInCloud)
    return gap("primary-refused-cloud", "Reading the open cloud model in this instance.");
  if (!primary.copyPath)
    return gap("primary-refused-no-saved-file", "The document has no saved file to copy.");
  return null;
}

/**
 * Pure correspondence gate: primary copy-time basis + scoped VersionGuid fingerprint + per-link
 * loaded state, document version and transform + `ChangesSince(primary, copyBasis)`.
 */
export function verifySpaceWorkerCorrespondence(
  primary: SpaceAcquisitionFingerprint,
  worker: SpaceAcquisitionFingerprint,
  primaryChanges: PrimaryChangeCheck,
  evaluatedAt: string = new Date().toISOString(),
): SpaceWorkerCorrespondence {
  const ineligible = checkPrimaryWorkerEligibility(primary, evaluatedAt);
  if (ineligible) return ineligible;

  const gap = (
    code: WorkerCorrespondenceGapCode,
    reason: string,
    mismatchedLinkUniqueIds: ReadonlyArray<string> = [],
  ): SpaceWorkerCorrespondence => ({
    kind: "gap",
    code,
    reason,
    evaluatedAt,
    primaryBasis: primary.basis,
    workerBasis: hasValidDocumentBasis(worker.basis) ? worker.basis : null,
    mismatchedLinkUniqueIds,
  });

  if (!hasValidDocumentBasis(worker.basis))
    return gap("worker-basis-missing", "Worker observation has no valid SDK basis.");
  if (sameDocumentBasis(primary.basis, worker.basis))
    return gap(
      "worker-basis-spoofed",
      "Worker observation must carry the worker's own SDK basis, never the primary's.",
    );
  if (!primaryChanges.complete || primaryChanges.intersectingChange)
    return gap(
      "primary-changed-since-copy",
      primaryChanges.reason ?? "Primary document changed during the worker run.",
    );
  if (
    !primary.documentVersionGuid ||
    !worker.documentVersionGuid ||
    primary.documentVersionGuid !== worker.documentVersionGuid
  )
    return gap(
      "document-version-mismatch",
      `Document version mismatch: primary='${primary.documentVersionGuid ?? "<none>"}', worker='${worker.documentVersionGuid ?? "<none>"}'.`,
    );
  if (primary.openWorksets !== worker.openWorksets)
    return gap(
      "workset-mismatch",
      `Open worksets mismatch: primary='${primary.openWorksets}', worker='${worker.openWorksets}'.`,
    );
  if (
    primary.elementCount !== worker.elementCount ||
    primary.elementsFingerprintSha256 !== worker.elementsFingerprintSha256
  )
    return gap(
      "element-fingerprint-mismatch",
      `Scoped element VersionGuid fingerprint mismatch (primary=${primary.elementCount}, worker=${worker.elementCount}).`,
    );

  return (
    verifyLinks(primary.links, worker.links, gap) ?? {
      kind: "match",
      evaluatedAt,
      primaryBasis: primary.basis,
      workerBasis: worker.basis,
    }
  );
}

function verifyLinks(
  primaryLinks: ReadonlyArray<SpaceLinkFingerprint>,
  workerLinks: ReadonlyArray<SpaceLinkFingerprint>,
  gap: (
    code: WorkerCorrespondenceGapCode,
    reason: string,
    links?: ReadonlyArray<string>,
  ) => SpaceWorkerCorrespondence,
): SpaceWorkerCorrespondence | null {
  const primaryById = new Map<string, SpaceLinkFingerprint>();
  for (const link of primaryLinks) {
    if (!link.linkUniqueId || primaryById.has(link.linkUniqueId))
      return gap("link-set-mismatch", "Primary has a missing or duplicate link UniqueId.", [
        link.linkUniqueId ?? "",
      ]);
    primaryById.set(link.linkUniqueId, link);
  }
  const workerById = new Map<string, SpaceLinkFingerprint>();
  for (const link of workerLinks) {
    if (!link.linkUniqueId || workerById.has(link.linkUniqueId))
      return gap("link-set-mismatch", "Worker has a missing or duplicate link UniqueId.", [
        link.linkUniqueId ?? "",
      ]);
    workerById.set(link.linkUniqueId, link);
  }
  const diff = [
    ...[...primaryById.keys()].filter((id) => !workerById.has(id)),
    ...[...workerById.keys()].filter((id) => !primaryById.has(id)),
  ].sort();
  if (diff.length > 0)
    return gap(
      "link-set-mismatch",
      `Link placement set differs (${diff.length} mismatched).`,
      diff,
    );

  for (const id of [...primaryById.keys()].sort()) {
    const p = primaryById.get(id)!;
    const w = workerById.get(id)!;
    if (p.state !== w.state)
      return gap("link-state-mismatch", `Link '${id}' state mismatch: ${p.state} vs ${w.state}.`, [
        id,
      ]);
    if (!sameTransform(p.toHost, w.toHost))
      return gap("link-transform-mismatch", `Link '${id}' transform mismatch.`, [id]);
    if (p.state === "loaded") {
      if (
        !p.linkDocumentVersionGuid ||
        !w.linkDocumentVersionGuid ||
        p.linkDocumentVersionGuid !== w.linkDocumentVersionGuid
      )
        return gap("link-document-version-mismatch", `Link '${id}' document version mismatch.`, [
          id,
        ]);
      if (p.openWorksets !== w.openWorksets)
        return gap("link-workset-mismatch", `Link '${id}' open worksets mismatch.`, [id]);
      if (
        (p.elementsFingerprintSha256 != null || w.elementsFingerprintSha256 != null) &&
        p.elementsFingerprintSha256 !== w.elementsFingerprintSha256
      )
        return gap(
          "link-element-fingerprint-mismatch",
          `Link '${id}' element fingerprint mismatch.`,
          [id],
        );
    }
  }
  return null;
}

interface SpaceSceneMemorySample {
  readonly startPrivateBytes: number;
  readonly peakPrivateBytes: number;
  readonly endPrivateBytes: number;
  readonly managedBytes: number;
}

export interface SpaceWorkerItemMeasurement {
  readonly id: string;
  readonly elapsedMs: number;
  readonly work?: unknown;
}

export interface SpaceWorkerMeasurements {
  readonly workerStartupMs: number | null;
  readonly copyMs: number | null;
  readonly detachedOpenMs: number | null;
  readonly copyAndOpenMs: number | null;
  readonly bridgeAttachMs: number | null;
  readonly revisionCheckMs: number | null;
  readonly linkCheckMs: number | null;
  readonly changesSinceCheckMs: number | null;
  readonly items: ReadonlyArray<SpaceWorkerItemMeasurement>;
  readonly workerDocCloseMs: number | null;
  readonly workerProcessStopMs: number | null;
  readonly cancelToGoneMs: number | null;
  readonly memory: {
    readonly workerBeforeCloseBytes: number | null;
    readonly workerAfterDocCloseBytes: number | null;
    readonly workerAfterStopBytes: number | null;
    readonly hostFreeBytesStart: number;
    readonly hostFreeBytesAfterDocClose: number | null;
    readonly hostFreeBytesAfterStop: number | null;
    readonly primarySceneMemory: SpaceSceneMemorySample | null;
  };
  readonly primaryStall: {
    readonly longestApiHoldMs: number | null;
    readonly cumulativeApiHoldMs: number | null;
    readonly foregroundLatencyMs: ReadonlyArray<number>;
  };
}

export interface SpaceWorkerTarget {
  readonly sessionId: string;
  readonly openId: string;
  readonly pid: number | null;
  readonly key: DocumentBasisRef["key"];
  readonly fence: DocumentBasisRef["fence"];
}

interface SpaceWorkerItem {
  readonly id: string;
  readonly scope: unknown;
}

export interface SpaceWorkerItemCapture {
  readonly capture: SpaceCapture;
  readonly acquiredUniqueIds: ReadonlyArray<string>;
  readonly work?: unknown;
}

export interface SpaceWorkerRequest {
  readonly primary: SpaceAcquisitionFingerprint;
  readonly items: ReadonlyArray<SpaceWorkerItem>;
  readonly signal?: AbortSignal;
  readonly primarySceneMemory?: SpaceSceneMemorySample | null;
  readonly primaryStall?: {
    readonly longestApiHoldMs: number | null;
    readonly cumulativeApiHoldMs: number | null;
    readonly foregroundLatencyMs: ReadonlyArray<number>;
  };
}

export interface SpaceWorkerPublishedObservation {
  readonly observationId: string;
  readonly standing: "current" | "dated";
  readonly created: boolean;
  readonly workerBasis: DocumentBasisRef;
  readonly primaryCopyBasis: DocumentBasisRef;
}

export interface SpaceWorkerRunResult {
  readonly status: "disabled" | "refused" | "published" | "gap" | "cancelled";
  readonly reason: string | null;
  readonly published: ReadonlyArray<SpaceWorkerPublishedObservation>;
  readonly correspondence: SpaceWorkerCorrespondence | null;
  readonly measurements: SpaceWorkerMeasurements;
}

export interface SpaceWorkerScratchFolder {
  readonly copy: (sourcePath: string, workerId: string) => Promise<string>;
  readonly remove: () => Promise<void>;
}

export interface SpaceWorkerPorts {
  readonly enabled: boolean;
  readonly sdk: <T>(args: string[]) => Effect.Effect<T, Error>;
  readonly workerLaunch: {
    readonly snapshot?: boolean;
    readonly project?: string;
    readonly allAddins?: boolean;
  };
  readonly scratch: () => Promise<SpaceWorkerScratchFolder>;
  readonly workerDocument: (
    sdkSessionId: string,
    openId: string,
  ) => Effect.Effect<SpaceWorkerTarget | undefined>;
  readonly readWorkerFingerprint: (
    target: SpaceWorkerTarget,
    primary: SpaceAcquisitionFingerprint,
  ) => Effect.Effect<SpaceAcquisitionFingerprint, Error>;
  readonly checkPrimaryChangesSince: (
    primary: SpaceAcquisitionFingerprint,
    acquiredUniqueIds: ReadonlyArray<string>,
  ) => Effect.Effect<PrimaryChangeCheck, Error>;
  readonly acquireItem: (
    target: SpaceWorkerTarget,
    item: SpaceWorkerItem,
    signal: AbortSignal,
  ) => Effect.Effect<SpaceWorkerItemCapture, Error>;
  readonly sampleProcessMemoryBytes?: (pid: number) => Effect.Effect<number | null>;
  readonly waitProcessGone?: (pid: number, sdkSessionId: string) => Effect.Effect<void>;
  readonly attachTimeoutMs?: number;
  readonly attachPollMs?: number;
  readonly now?: () => number;
}

export const emptySpaceWorkerMeasurements = (
  request: SpaceWorkerRequest,
  hostFreeBytesStart: number,
): SpaceWorkerMeasurements => ({
  workerStartupMs: null,
  copyMs: null,
  detachedOpenMs: null,
  copyAndOpenMs: null,
  bridgeAttachMs: null,
  revisionCheckMs: null,
  linkCheckMs: null,
  changesSinceCheckMs: null,
  items: [],
  workerDocCloseMs: null,
  workerProcessStopMs: null,
  cancelToGoneMs: null,
  memory: {
    workerBeforeCloseBytes: null,
    workerAfterDocCloseBytes: null,
    workerAfterStopBytes: null,
    hostFreeBytesStart,
    hostFreeBytesAfterDocClose: null,
    hostFreeBytesAfterStop: null,
    primarySceneMemory: request.primarySceneMemory ?? null,
  },
  primaryStall: request.primaryStall ?? {
    longestApiHoldMs: null,
    cumulativeApiHoldMs: null,
    foregroundLatencyMs: [],
  },
});
