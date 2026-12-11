import { fixtureFence } from "./document-fixture.ts";
import type { DocumentKey } from "../../src/agent/document-key.ts";
import type { DiscoveryMachine } from "../../src/agent/discovery-machine.ts";
import type {
  Machine,
  MachineAttachment,
  MachineAttachmentDocument,
} from "../../src/agent/machine.ts";

const at = "2026-10-12T12:00:00.000Z";
const leg = { observedAtUtc: at, attemptedAtUtc: at, error: null };
type Attachment = Pick<MachineAttachment, "session" | "lineage"> & {
  documents:
    | readonly (Omit<MachineAttachmentDocument, "access" | "session" | "fence" | "key"> &
        Partial<Pick<MachineAttachmentDocument, "fence">> & { readonly key: DocumentKey })[]
    | null;
};
export function machineFixture(
  attachments: readonly Attachment[] = [],
): Machine & DiscoveryMachine {
  return {
    observedAtUtc: at,
    host: null,
    legs: { sessions: leg, attachments: leg },
    update: {
      plan: null,
      receipt: null,
      requestId: null,
      admittedPlanId: null,
      planLeg: leg,
      receiptLeg: leg,
      lifecycle: { state: "idle" as const },
      showUpdateResult: false,
      automatic: true,
    },
    revit: {
      years: [2025],
      unclassifiedAttachments: [],
      sessions: attachments.map((attachment, index) => ({
        whose: "you",
        row: {
          case: "controlled-active",
          custody: "controlled",
          id: `sdk-${index}`,
          year: 2025,
          observedAtUtc: at,
          execution: { allowed: true, code: null, detail: null },
          detail: "",
          dialogs: null,
          origin: "test",
          project: null,
          worktree: "C:/test",
          process: { pid: index + 1, processStartUtc: at, executable: "Revit.exe" },
          shape: {
            payload: "installed",
            purpose: "interactive",
            reload: "none",
            posture: "foreground",
            quarantine: false,
          },
          receipt: {
            payload: "installed",
            generationRoot: "C:/test/installed",
            receiptPath: "test.json",
          },
          bridge: {
            bridge: "ready",
            phase: "ready",
            documents: [],
            lineage: [],
            modal: null,
            privateBytes: null,
            queue: null,
            sessionDescriptor: null,
            unresponsive: false,
          },
        },
        documents: null,
        holdings: null,
        holdingsLeg: { observedAtUtc: null, attemptedAtUtc: null, error: null },
        documentsLeg: leg,
        attachment: {
          ...attachment,
          pid: index + 1,
          processStartUtcUnixMs: Date.parse(at),
          documentIdentity: "sdk-open-v1",
          documents:
            attachment.documents?.map((doc) => ({
              fence: fixtureFence({ incarnationId: attachment.session, openId: doc.openId }),
              ...doc,
              session: attachment.session,
              access: { kind: "read" },
            })) ?? null,
        },
      })),
    },
  };
}
