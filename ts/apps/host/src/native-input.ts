import { nativeRequestSchema } from "@pe/host-contracts/decoders";
import { Ajv, type ValidateFunction } from "ajv";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { workAdmissionSchema } from "@pe/host-contracts/agent";
import { Refused } from "@pe/host-core";
import { z } from "zod";
import type { HostOperationKey, OpRequestOf } from "@pe/host-contracts/operation-types";

const validator = new Ajv({ strict: false, allErrors: true });
const compiled = new Map<string, ValidateFunction>();
const contracts = new Map<string, string | null | undefined>(
  hostOpCatalog.map((operation) => [operation.key, operation.requestSchemaJson]),
);

/** Project admission context away once; native validation still rejects every other unknown key. */
const nativeRequestInput = (input: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(input).filter(([key]) => !Object.hasOwn(workAdmissionSchema.shape, key)),
  );
/** C# request metadata validates captured execution again after persistence or recovery. */
function nativeInputProblem(key: string, input: unknown, json = contracts.get(key)): string | null {
  if (!json) return null;
  let check = compiled.get(json);
  if (!check) {
    const schema = JSON.parse(json);
    delete schema.$schema;
    check = validator.compile(schema);
    compiled.set(json, check);
  }
  return check(input)
    ? null
    : `Invalid native input for '${key}': ${validator.errorsText(check.errors)}`;
}

export function validateNativeInput(key: string, input: unknown, json = contracts.get(key)): void {
  const problem = nativeInputProblem(key, input, json);
  if (problem) throw new Refused({ problem: "native.input", status: 409, message: problem });
}

/** Prepared payloads use the same generated DTO authority as the native dispatch boundary. */
export const nativeInputSchema = <K extends HostOperationKey>(key: K): z.ZodType<OpRequestOf<K>> =>
  nativeRequestSchema(key);
