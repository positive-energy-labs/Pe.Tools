import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/decoders";
import { productRefusal } from "@pe/host-internal/product-command";
import { requireScriptSuccess } from "./operation-script.ts";

/** Whether a native step's answer is a success; the live step and its recovery read share it. */
export const stepCheck = (key: string, input: unknown) => (value: unknown) => {
  if (key === "scripting.execute") requireScriptSuccess(value);
  if (isTemporary(key) && !temporarySucceeded(value))
    throw productRefusal("Temporary lifecycle requires reconciliation");
  if (key === "revit.apply.command.execute") {
    const requested = nativeRequestSchema(key).safeParse(input);
    const reported = nativeResponseSchema(key).safeParse(value);
    if (
      !requested.success ||
      !reported.success ||
      requested.data.commandId !== reported.data.commandId
    )
      throw productRefusal(
        "Revit did not confirm the requested ribbon command.",
        "step.unknown",
        503,
      );
  }
};

const isTemporary = (key: string) =>
  key === "family.temporary.acquire" || key === "document.temporary.release";

function temporarySucceeded(value: unknown): boolean {
  const status = value && typeof value === "object" && "status" in value ? value.status : undefined;
  return status === "acquired" || status === "borrowed" || status === "released";
}
