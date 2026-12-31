import { nativeRequestSchema, nativeResponseSchema } from "@pe/host-contracts/native-schemas";
import { productRefusal } from "@pe/host-internal/product-command";
import { requireScriptSuccess } from "./operation-script.ts";

export const stepCheck = (key: string, input: unknown) => (value: unknown) => {
  if (key === "scripting.execute") requireScriptSuccess(value);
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
