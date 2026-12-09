import {
  familyCaptureSchema,
  type FamilyReadKey,
  type WorkKey,
  type DocumentKey,
} from "@pe/host-contracts/agent";
import { contextFetch as fetch } from "@pe/runtime/context";

export async function readFamilyCapture(
  key: FamilyReadKey,
  input: unknown,
  scope: WorkKey,
  target: DocumentKey | undefined,
  base = "",
  session?: string,
) {
  const response = await fetch(`${base}/family/readings`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(session ? { "x-pe-bridge-session-id": session } : {}),
    },
    body: JSON.stringify({ key, input, scope, target }),
  });
  const value = await response.json();
  if (!response.ok)
    throw Object.assign(
      Error((value as { error?: string }).error ?? `Family read failed (${response.status})`),
      { status: response.status },
    );
  return familyCaptureSchema.parse(value);
}
