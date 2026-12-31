import { actionAdmissionSchema, executionTargetSchema } from "@pe/host-contracts/agent";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { commands } from "@pe/product-catalog/actions";
import { isTsOnlyOperationKey, tsOnlyOperationCatalog } from "@pe/product-catalog/operations";

const hostOps = new Map<string, (typeof hostOpCatalog)[number]>(
  hostOpCatalog.map((o) => [o.key, o]),
);
const tsOps = new Map<string, (typeof tsOnlyOperationCatalog)[number]>(
  tsOnlyOperationCatalog.map((o) => [o.key, o]),
);
const HOST = '{ kind: "host" }';
const DOC_FENCE = '{ kind: "document", key: "<documentKey>", fence, session }';
const kindOf = (n: string) =>
  n.startsWith("family") ? "family" : n.startsWith("project") ? "project" : "open";
const admit = (k: string, t: string, note = "") =>
  `'${k}' takes target ${t}${note}; call host("actions.admit", { body: { id: crypto.randomUUID(), key: ${JSON.stringify(k)}, target: ${t}, input: {} } }).`;
const readCall = (k: string, n: string) => {
  const base = `host("operation.call", { body: { key: ${JSON.stringify(k)}, request: {} } }) in a TypeScript run`;
  return n === "nothing" || n === "session"
    ? base
    : `${base} with documentKey set to an open ${kindOf(n)} document`;
};

export const readTargetMessage = (k: string, n: string) =>
  `'${k}' needs an open ${kindOf(n)} document; call ${readCall(k, n)}.`;

export function admissionTargetMessage(key: string): string {
  if (Object.hasOwn(commands, key)) {
    const cmd = commands[key as keyof typeof commands];
    if ("announce" in cmd && "target" in cmd)
      return admit(key, HOST, ' (or { kind: "sdk-session", selection: {} })');
    return cmd.needs === "nothing"
      ? admit(key, HOST)
      : admit(key, DOC_FENCE, ` (open ${kindOf(cmd.needs)} document from find())`);
  }
  if (isTsOnlyOperationKey(key)) {
    const op = tsOps.get(key);
    return op && (op.effect === "Read" || op.effect === "TransactRead")
      ? `'${key}' is a read operation; call ${readCall(key, op.needs)}.`
      : admit(key, HOST);
  }
  const op = hostOps.get(key);
  if (!op)
    return `'${key}' requires target (${HOST}, { kind: "session", session }, or { kind: "document", key }); call find().`;
  if ((op.effect === "Read" || op.effect === "TransactRead") && key !== "scripting.execute")
    return `'${key}' is a read operation; call ${readCall(key, op.needs)}.`;
  if (op.needs === "nothing")
    return admit(key, '{ kind: "session", session }', " (session from find())");
  const shape =
    key === "scripting.execute" || key === "project.home.set"
      ? DOC_FENCE
      : '{ kind: "document", key: "<documentKey>" }';
  return admit(key, shape, ` (open ${kindOf(op.needs)} document from find())`);
}

export function parseActionAdmission(body: unknown) {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const { key, target } = body as Record<string, unknown>;
    if (typeof key === "string" && key && !executionTargetSchema.safeParse(target).success)
      throw Error(admissionTargetMessage(key));
  }
  return actionAdmissionSchema.parse(body);
}
