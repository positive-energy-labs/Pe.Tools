import { actionAdmissionSchema, executionTargetSchema } from "@pe/host-contracts/agent";
import { hostOpCatalog } from "@pe/host-contracts/catalog";
import { commands } from "@pe/product-catalog/actions";
import {
  isAnyOperationKey,
  isTsOnlyOperationKey,
  tsOnlyOperationCatalog,
} from "@pe/product-catalog/operations";

const hostOps = new Map<string, (typeof hostOpCatalog)[number]>(
  hostOpCatalog.map((o) => [o.key, o]),
);
const tsOps = new Map<string, (typeof tsOnlyOperationCatalog)[number]>(
  tsOnlyOperationCatalog.map((o) => [o.key, o]),
);
const HOST = '{ kind: "host" }';
const DOC_FENCE = '{ kind: "document", key: "<documentKey>", fence, session }';
const openDoc = (n: string) =>
  `${n.startsWith("family") ? "open family" : n.startsWith("project") ? "open project" : "open"} document`;
const payload = (key: string, given?: unknown) => {
  if (given && typeof given === "object" && !Array.isArray(given) && Object.keys(given).length) {
    const raw = JSON.stringify(given);
    if (raw.length <= 160) return raw;
  }
  const schema = hostOps.get(key)?.requestSchemaJson;
  const req = schema ? ((JSON.parse(schema) as { required?: string[] }).required ?? []) : [];
  return req.length ? JSON.stringify(Object.fromEntries(req.map((k) => [k, `<${k}>`]))) : "{}";
};
const admit = (k: string, t: string, given?: unknown, note = "") =>
  `'${k}' takes target ${t}${note}; call host("actions.admit", { body: { id: crypto.randomUUID(), key: ${JSON.stringify(k)}, target: ${t}, input: ${payload(k, given)} } }).`;
const readCall = (k: string, n: string, given?: unknown) => {
  const base = `host("operation.call", { body: { key: ${JSON.stringify(k)}, request: ${payload(k, given)} } }) in a TypeScript run`;
  return n === "nothing" || n === "session"
    ? base
    : `${base} with documentKey set to an ${openDoc(n)}`;
};

export const readTargetMessage = (k: string, n: string, given?: unknown) =>
  `'${k}' needs an ${openDoc(n)}; call ${readCall(k, n, given)}.`;

export function admissionTargetMessage(key: string, given?: unknown): string {
  if (Object.hasOwn(commands, key)) {
    const cmd = commands[key as keyof typeof commands];
    if ("announce" in cmd && "target" in cmd)
      return admit(key, HOST, given, ' (or { kind: "sdk-session", selection: {} })');
    return cmd.needs === "nothing"
      ? admit(key, HOST, given)
      : admit(key, DOC_FENCE, given, ` (${openDoc(cmd.needs)} from find())`);
  }
  if (isTsOnlyOperationKey(key)) {
    const op = tsOps.get(key);
    return op && (op.effect === "Read" || op.effect === "TransactRead")
      ? `'${key}' is a read operation; call ${readCall(key, op.needs, given)}.`
      : admit(key, HOST, given);
  }
  const op = hostOps.get(key);
  if (!op)
    return `'${key}' requires target (${HOST}, { kind: "session", session }, or { kind: "document", key }); call find().`;
  if ((op.effect === "Read" || op.effect === "TransactRead") && key !== "scripting.execute")
    return `'${key}' is a read operation; call ${readCall(key, op.needs, given)}.`;
  if (op.needs === "nothing")
    return admit(key, '{ kind: "session", session }', given, " (session from find())");
  const shape =
    key === "scripting.execute" || key === "project.home.set"
      ? DOC_FENCE
      : '{ kind: "document", key: "<documentKey>" }';
  return admit(key, shape, given, ` (${openDoc(op.needs)} from find())`);
}

export function parseActionAdmission(body: unknown) {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const { key, target, input } = body as Record<string, unknown>;
    if (typeof key === "string" && key.startsWith("op:") && isAnyOperationKey(key.slice(3)))
      throw Error(`Omit the op: prefix. ${admissionTargetMessage(key.slice(3), input)}`);
    if (typeof key === "string" && key && !executionTargetSchema.safeParse(target).success)
      throw Error(admissionTargetMessage(key, input));
  }
  return actionAdmissionSchema.parse(body);
}
