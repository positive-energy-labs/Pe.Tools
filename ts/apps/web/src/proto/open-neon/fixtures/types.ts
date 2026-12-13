export type RevitYear = 2024 | 2025 | 2026;

export type SessionCustody = "controlled" | "observed" | "foreign-refused";
export type SessionOwner = "you" | "pea" | "foreign";
export type SessionPosture = "foreground" | "background";
export type SessionPayload = "installed" | "checkout" | "snapshot";
export type SessionHealth =
  | "ready"
  | "running"
  | "boot-blocked"
  | "modal-blocked"
  | "booting"
  | "stalled";

export interface DialogButton {
  readonly id: string;
  readonly label: string;
  readonly role?: "primary" | "cancel" | "danger";
}

export interface BlockingDialog {
  readonly hwnd: string;
  readonly observationId: string;
  readonly expiresAtLabel: string;
  readonly title: string;
  readonly body: string;
  readonly category:
    | "unsigned-addin"
    | "unresolved-links"
    | "upgrade-notice"
    | "worksharing-warning";
  readonly buttons: readonly DialogButton[];
  readonly requiresManualInRevit: boolean;
  readonly seatLease: {
    readonly holder: string;
    readonly leaseId: string;
    readonly expiresInSec: number;
  } | null;
  readonly peekSummary: {
    readonly windowTitle: string;
    readonly width: number;
    readonly height: number;
    readonly capturedAt: string;
    readonly lines: readonly string[];
  };
}

export interface DocumentHoldings {
  readonly observedAt: string;
  readonly unsavedEdits: number;
  readonly savedNotSynced: boolean;
  readonly centralChangesSinceSync: number;
  readonly borrowedElements: readonly {
    readonly id: string;
    readonly name: string;
    readonly category: string;
    readonly workset: string;
  }[];
  readonly ownedWorksets: readonly string[];
  readonly requesters: readonly {
    readonly user: string;
    readonly elementName: string;
    readonly requestedAt: string;
  }[];
}

export interface OpenDocument {
  readonly openId: string;
  readonly key: string;
  readonly title: string;
  readonly path: string;
  readonly selector: string;
  readonly persistence: "local" | "cloud" | "detached" | "unsaved-template";
  readonly isActive: boolean;
  readonly isFamily: boolean;
  readonly isWorkshared: boolean;
  readonly isDetached: boolean;
  readonly savedYear: RevitYear;
  readonly isModified: boolean;
  readonly savedNotSynced: boolean;
  readonly cloudMeta?: {
    readonly region: string;
    readonly projectGuid: string;
    readonly modelGuid: string;
    readonly hubName: string;
    readonly projectName: string;
    readonly versionNumber: number;
  };
  readonly centralPath: string | null;
  readonly missingLinks: readonly string[];
  readonly holdings: DocumentHoldings | null;
  readonly acquisitionId?: string;
}

export interface PeaAcquisition {
  readonly id: string;
  readonly sessionId: string;
  readonly sourceTitle: string;
  readonly sourceSelector: string;
  readonly sourceKind: "local-copy" | "aps-cloud-version";
  readonly cloudVersionUrn?: string;
  readonly baselinePath: string;
  readonly workCopyPath: string;
  readonly resultPath: string;
  readonly status: "working" | "ready-for-handover" | "handed-over";
  readonly workSummary: string;
  readonly changedCount: number;
  readonly uncomparedNotes: readonly string[];
  readonly diffPreview: readonly {
    readonly subject: string;
    readonly field: string;
    readonly before: string;
    readonly after: string;
  }[];
  readonly handedOverAt: string | null;
}

export interface LiveSession {
  readonly id: string;
  readonly displayName: string;
  readonly pid: number;
  readonly year: RevitYear;
  readonly owner: SessionOwner;
  readonly custody: SessionCustody;
  readonly posture: SessionPosture;
  readonly payload: SessionPayload;
  readonly quarantine: boolean; // true = private add-ins, false = all-addins
  readonly reloadCapable: boolean; // checkout hot-reload
  readonly health: SessionHealth;
  readonly worktreeOrRoot: string;
  readonly descriptorPath: string;
  readonly uptimeLabel: string;
  readonly memoryMb: number;
  readonly queuedOp: string | null;
  readonly execution: {
    readonly allowed: boolean;
    readonly code: string | null;
    readonly detail: string | null;
  };
  readonly dialog: BlockingDialog | null;
  readonly documents: readonly OpenDocument[];
  readonly acquisitionId?: string;
  readonly lastBuildStamp?: string;
}

export type CatalogSourceKind = "recent" | "cloud" | "template" | "local";

export interface CatalogDocument {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly selector: string;
  readonly kind: CatalogSourceKind;
  readonly isFamily: boolean;
  readonly isCloud: boolean;
  readonly isWorkshared: boolean;
  readonly savedYear: RevitYear;
  readonly lastOpenedLabel: string;
  readonly cloudIdentityKey: string | null;
  readonly cloudLocation?: {
    readonly hub: string;
    readonly project: string;
    readonly projectId: string;
    readonly folder: string;
    readonly itemId: string;
    readonly latestVersion: number;
    readonly versions: readonly {
      readonly versionNumber: number;
      readonly urn: string;
      readonly updatedAt: string;
      readonly author: string;
    }[];
  };
  readonly unsyncedLocalCache: {
    readonly editCount: number;
    readonly savedAtLabel: string;
  } | null;
  readonly missingLinks: readonly string[];
  readonly templateFamilyType?: "project" | "family";
}

export interface LaunchOptions {
  readonly source: string;
  readonly sourceTitle: string;
  readonly sourceKind: CatalogSourceKind;
  readonly isCloud: boolean;
  readonly isWorkshared: boolean;
  readonly isTemplate: boolean;
  readonly savedYear: RevitYear;
  /** Target existing session ID, or "auto" (match year / start), or "start-new". */
  readonly targetMode: "auto" | "session" | "start-new";
  readonly targetSessionId: string | null;
  readonly startYear: RevitYear;
  readonly startOwner: "you" | "pea";
  readonly startAllAddins: boolean;
  readonly startSessionName: string;
  readonly devLane: boolean;
  readonly devProject: string;
  readonly devDevtools: boolean;
  readonly devSnapshot: boolean;
  readonly windowMode: "windowed" | "headless";
  readonly detach: boolean;
  readonly upgrade: boolean;
  readonly unsynced: "unset" | "keep" | "discard";
  readonly links: "refuse" | "allow";
  readonly reload: boolean;
  readonly waitMode: "wait" | "no-wait";
  readonly deadline: string;
  readonly cloudVersionUrn: string | null;
}

export interface PreflightIssue {
  readonly severity: "blocker" | "caution" | "info";
  readonly code: string;
  readonly headline: string;
  readonly detail: string;
  readonly fixAction?: {
    readonly label: string;
    readonly patch: Partial<LaunchOptions>;
  };
}

export interface PreflightReport {
  readonly ready: boolean;
  readonly resolvedTarget:
    | { readonly kind: "reuse"; readonly session: LiveSession }
    | {
        readonly kind: "start";
        readonly year: RevitYear;
        readonly owner: "you" | "pea";
        readonly quarantine: boolean;
        readonly id: string;
      }
    | { readonly kind: "already-open"; readonly session: LiveSession; readonly doc: OpenDocument }
    | { readonly kind: "refused"; readonly code: string; readonly detail: string };
  readonly issues: readonly PreflightIssue[];
  readonly cliPreview: string;
  readonly planSteps: readonly string[];
}

export interface SdkReceipt {
  readonly id: string;
  readonly requestId: string;
  readonly timestamp: string;
  readonly command: string;
  readonly cli: string;
  readonly status: "ok" | "refused" | "plan" | "held";
  readonly summary: string;
  readonly code?: string;
  readonly detail?: string;
  readonly actor: "human" | "pea";
  readonly payloadJson: string;
}

export interface WorkstationState {
  readonly installedYears: readonly RevitYear[];
  readonly sessions: readonly LiveSession[];
  readonly catalog: readonly CatalogDocument[];
  readonly acquisitions: readonly PeaAcquisition[];
  readonly receipts: readonly SdkReceipt[];
  readonly devLaneAvailable: boolean;
}
