import type { UpdatePhase, UpdateProgress } from "@pe/host-contracts/pe-revit-contract";
import type { StoredFile } from "@pe/host-contracts/node/kinds";
import type { FinalUpdateOutcome } from "@pe/host-contracts/agent";
import { z } from "zod";
import type { Receipt, updateAdmissionKind } from "./update-record.ts";
import type { UpdateRunner } from "./update-sdk.ts";

export class UpdateLaunchFailure extends Error {}
export class UpdateApplyRefusal extends Error {}
export class UpdateResponseRefusal extends Error {}
export class UpdateAbandoned extends Error {
  constructor(readonly requestId: string) {
    super(
      "This update request was abandoned. The installer may still finish and restart Pe.Tools.",
    );
  }
}
export const isUpdatePlanId = (id: unknown): id is string =>
  typeof id === "string" && z.uuid().safeParse(id).success && id === id.toLowerCase();

/**
 * An update fact for the receipt spine to publish. The reader announces; it never notifies. A
 * settled fact fires on the transition into a terminal receipt, so a re-read of the same terminal
 * receipt (a successor host loading it, the diagnostic re-persist) announces nothing twice.
 */
export type UpdateFact =
  | { readonly kind: "available"; readonly version: string; readonly automatic: boolean }
  | {
      readonly kind: "settled";
      readonly requestId: string;
      readonly state: FinalUpdateOutcome["status"];
      readonly version: string | null;
      /** The installed version this update replaced, from the plan it was admitted against. */
      readonly fromVersion: string | null;
      readonly finishedAtUtc: string;
      /** Admission to the last observed leg, the same window `UpdateResult` reports; null when unreadable. */
      readonly elapsedMs: number | null;
      /** The terminal SDK receipt: the source of phase timings, read for them on demand. */
      readonly receipt: Receipt | UpdateProgress | null;
      readonly detail: string | null;
      readonly automatic: boolean | null;
      /** The first leg that did not finish ok, and its exit code: the remote-safe failure reason. */
      readonly failedLeg: Receipt["legs"][number]["name"] | UpdatePhase | null;
      readonly exitCode: number | null;
    };

export interface UpdateReaderOptions {
  readonly file: ReturnType<typeof updateAdmissionKind.in>;
  readonly run: UpdateRunner;
  readonly installed: boolean;
  readonly pid: number;
  readonly boundPort?: () => number | null;
  /** The installed product manifest; the SDK resolves the install root from it (`update.not-installed` otherwise). */
  readonly manifest?: string;
  readonly serviceFile?: string;
  readonly sessionFilesRoot?: string;
  /** Present means automatic updates are off; absent (the default) means on. */
  readonly automaticOff?: StoredFile<string, "state">;
  /** The spine's intake for update facts; absent in tests that do not observe them. */
  readonly fact?: (fact: UpdateFact) => void;
  /**
   * The one exit path: called once per request when its persisted receipt first shows a confirmed
   * running handoff, wherever that receipt was learned (apply, lost-ack recovery, late recovery).
   */
  readonly handoff?: (requestId: string, warningMs: number) => void;
  readonly now?: () => string;
}
