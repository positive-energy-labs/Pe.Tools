import { Ajv, type ValidateFunction } from "ajv";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { Refused } from "@pe/host-core";

const validator = new Ajv({ strict: false, allErrors: true });
const compiled = new Map<string, ValidateFunction>();
const contracts = new Map<string, string | null | undefined>(
  hostOpCatalog.map((operation) => [operation.key, operation.requestSchemaJson]),
);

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
  if (problem)
    throw new Refused({
      next: { kind: "again" },
      problem: "native.input",
      status: 409,
      message: problem,
    });
}
