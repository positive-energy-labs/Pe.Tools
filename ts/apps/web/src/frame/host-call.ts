import { documentKeyOf, type OpenFence } from "@pe/host-contracts/agent";
import { submitAction } from "@pe/product-catalog/client/actions";
import { callHostOp } from "#/host/client";

/** One Find's Host door (frame/run-op.ts): reads on `/call`, every other effect journaled. */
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

export const admitOp = (
  key: string,
  input: object,
  target: { key: string; fence: OpenFence; session: string | null },
) =>
  submitAction(
    {
      id: crypto.randomUUID(),
      key,
      target: {
        kind: "document",
        key: documentKeyOf(target.key),
        fence: target.fence,
        session: target.session ?? undefined,
      },
      input: { ...input },
    },
    "",
    30_000,
  );
