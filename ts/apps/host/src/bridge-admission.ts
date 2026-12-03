import { admittedRouteEntries, nativeProcessSchema } from "@pe/agent-contracts";
import {
  BRIDGE_CONTRACT_VERSION,
  HOST_CONTRACT_VERSION,
  type BridgeRegistrationRequest,
  type Lane,
} from "@pe/host-contracts/contracts";
import { sessionListArgv } from "@pe/host-contracts/pe-revit-contract";
import { runtimeOwnerRejection } from "@pe/host-contracts/service-identity";
import { linkedCatalog } from "@pe/mcps/product-catalog";
import { Effect } from "effect";
import { z } from "zod";
import { hostOwnership, hostRevitState } from "./host-ownership.ts";
import { runPeRevitCli } from "./session-route.ts";

/** Provenance grants only the Internal leaves its owner declares in the catalog. */
export function commandLeafRefusal(
  operationKey: string,
  command: string | undefined,
): string | null {
  const leaf = linkedCatalog().entries.get(operationKey);
  if (!leaf?.internal) return null;
  if (
    command &&
    [...admittedRouteEntries.values()].some(
      (registration) =>
        registration.available() && registration.entries[command]?.native?.includes(operationKey),
    )
  )
    return null;
  const owner =
    command &&
    linkedCatalog().entries.get(command.startsWith("route:") ? command : `command:${command}`);
  return owner &&
    owner.uses.some((use) => (typeof use === "string" ? use : use.key) === operationKey)
    ? null
    : `Command '${command ?? "(none)"}' does not declare Internal leaf '${operationKey}'`;
}

export function getBridgeRegistrationRejection(registration: BridgeRegistrationRequest) {
  if (
    !Number.isInteger(registration.processId) ||
    registration.processId <= 0 ||
    !Number.isFinite(registration.processStartUtcUnixMs) ||
    (registration.processStartUtcUnixMs ?? 0) <= 0
  )
    return "Bridge registration requires a verified process incarnation.";
  if (registration.contractVersion !== BRIDGE_CONTRACT_VERSION)
    return `Unsupported bridge contract version '${registration.contractVersion}'. Expected '${BRIDGE_CONTRACT_VERSION}'.`;
  if (registration.hostContractVersion !== HOST_CONTRACT_VERSION)
    return `Unsupported Host contract version '${registration.hostContractVersion ?? "<missing>"}'. Expected '${HOST_CONTRACT_VERSION}'.`;
  return runtimeOwnerRejection(hostOwnership, registration);
}

/** Accepts only Host/UI lanes; lane-less sessions remain targetable by process identity. */
const LANES: readonly Lane[] = ["dev", "installed"];

export function normalizeSessionLane(lane: string | null | undefined): Lane | null {
  const normalized = lane?.trim().toLowerCase();
  return LANES.find((known) => known === normalized) ?? null;
}

const homeSessionCensus = z.object({
  exitCode: z.literal(0),
  diagnostics: z.tuple([]),
  result: z.object({
    sessions: z.tuple([
      z.object({
        id: z.string(),
        case: z.string(),
        process: nativeProcessSchema.optional(),
        attempt: z
          .object({ attempt: z.string(), process: nativeProcessSchema.optional() })
          .optional(),
      }),
    ]),
    unreadableReceipts: z.tuple([]),
    processReadErrors: z.tuple([]),
  }),
});

export const admitHomeRegistration = Effect.fn("RevitBridge.admitHomeRegistration")(function* (
  registration: BridgeRegistrationRequest,
) {
  if (hostRevitState.kind !== "isolated") return true;
  const id = registration.sdkSessionId;
  if (!id) return false;
  const outcome = yield* Effect.result(
    runPeRevitCli(sessionListArgv({ id })).pipe(
      Effect.flatMap((stdout) => Effect.try(() => homeSessionCensus.parse(JSON.parse(stdout)))),
      Effect.timeout("5 seconds"),
    ),
  );
  if (outcome._tag === "Failure") return false;
  const [row] = outcome.success.result.sessions;
  const process =
    row.case === "controlled-active"
      ? row.process
      : row.case === "controlled-pending" && row.attempt?.attempt === "launched"
        ? row.attempt.process
        : undefined;
  return (
    row.id === id &&
    process?.pid === registration.processId &&
    Date.parse(process.processStartUtc) === registration.processStartUtcUnixMs
  );
});
