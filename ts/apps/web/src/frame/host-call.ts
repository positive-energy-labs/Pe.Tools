import {
  capabilityActOutcomeSchema,
  documentKeyOf,
  type ExecutionTarget,
  type OpenFence,
} from "@pe/host-contracts/agent";
import { readPeError } from "@pe/host-contracts/pe-api";
import { submitAction } from "@pe/product-catalog/client/actions";
import { callHostOp } from "#/host/client";
import { peClient } from "#/host/pe-client";

export type OpenedTarget = { key: string; fence: OpenFence; session: string | null };
const documentTarget = ({ key, fence, session }: OpenedTarget): ExecutionTarget => ({
  kind: "document",
  key: documentKeyOf(key),
  fence,
  session: session ?? undefined,
});

export const readOp = (
  key: string,
  request: object,
  documentKey: string | null,
  session: string | null,
) =>
  callHostOp(key, request, {
    documentKey: documentKey ?? undefined,
    bridgeSessionId: session ?? undefined,
  });

export const admitOp = (key: string, input: object, target: OpenedTarget | null) =>
  submitAction(
    {
      id: crypto.randomUUID(),
      key,
      target: target ? documentTarget(target) : { kind: "host" },
      input: { ...input },
    },
    "",
    30_000,
  );

export async function postRevitCommand(commandId: string, target: OpenedTarget) {
  const response = await peClient.response(
    "capabilities.act",
    {
      body: {
        id: crypto.randomUUID(),
        key: `revit:${commandId}`,
        target: documentTarget(target),
      },
    },
    { signal: AbortSignal.timeout(35_000) },
  );
  const notDispatched = response.headers.get("x-pe-not-dispatched") === "1";
  if (!response.ok) {
    const { code, message } = await readPeError(response);
    return { kind: "refused" as const, code, reason: message, notDispatched };
  }
  return { ...capabilityActOutcomeSchema.parse(await response.json()), notDispatched };
}
