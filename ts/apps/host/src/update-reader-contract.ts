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

export type UpdateFact =
  | { readonly kind: "available"; readonly version: string; readonly automatic: boolean }
  | {
      readonly kind: "settled";
      readonly requestId: string;
      readonly state: FinalUpdateOutcome["status"];
      readonly version: string | null;
      readonly fromVersion: string | null;
      readonly finishedAtUtc: string;
      readonly elapsedMs: number | null;
      readonly receipt: Receipt | UpdateProgress | null;
      readonly detail: string | null;
      readonly automatic: boolean | null;
      readonly failedLeg: Receipt["legs"][number]["name"] | UpdatePhase | null;
      readonly exitCode: number | null;
    };

export interface UpdateReaderOptions {
  readonly file: ReturnType<typeof updateAdmissionKind.in>;
  readonly run: UpdateRunner;
  readonly installed: boolean;
  readonly pid: number;
  readonly boundPort?: () => number | null;
  readonly manifest?: string;
  readonly serviceFile?: string;
  readonly sessionFilesRoot?: string;
  readonly automaticOff?: StoredFile<string, "state">;
  readonly fact?: (fact: UpdateFact) => void;
  readonly handoff?: (requestId: string, warningMs: number) => void;
  readonly now?: () => string;
}
