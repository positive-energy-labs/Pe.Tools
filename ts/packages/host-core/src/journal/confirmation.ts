/** Internal bind-scoped ConfirmationToken registry (not exported from `@pe/host-core`). */
import type { ConfirmationToken, RetirementCellSpec } from "../services.ts";
import { sha256Hex } from "../sha256.ts";
import { canonicalJson } from "./json.ts";

export const valueHashOf = (value: unknown) => sha256Hex(canonicalJson(value));
const freezeDeep = <T>(v: T): T => {
  if (v && typeof v === "object") {
    Object.keys(v).forEach((k) => freezeDeep((v as Record<string, unknown>)[k]));
    Object.freeze(v);
  }
  return v;
};
const clone = <T>(v: T): T => freezeDeep(JSON.parse(canonicalJson(v)) as T);

export type BoundCellRecord = RetirementCellSpec & {
  readonly bindId: symbol;
  readonly index: number;
};
export type BoundTokenAuthority = {
  readonly bindId: symbol;
  readonly cells: ReadonlyArray<BoundCellRecord>;
};
const tokens = new WeakMap<object, BoundCellRecord>();
const authorities = new WeakMap<object, BoundTokenAuthority>();

export function mintLeafToken(bindId: symbol, index: number, c: RetirementCellSpec) {
  const okPath = Array.isArray(c.path) && c.path.every((s) => typeof s === "string");
  if (
    !Number.isInteger(c.consumedAt) ||
    c.consumedAt < 0 ||
    !/^[0-9a-f]{64}$/.test(c.valueHash) ||
    !okPath
  )
    throw new TypeError("Invalid ConfirmationToken cell spec");
  const base: RetirementCellSpec = {
    work: c.work,
    consumedAt: c.consumedAt,
    path: c.path,
    valueHash: c.valueHash,
    ...(c.stepId !== undefined ? { stepId: c.stepId } : {}),
  };
  const record: BoundCellRecord = Object.freeze({ bindId, index, ...clone(base) });
  const token = Object.freeze(Object.assign(Object.create(null), clone(base))) as ConfirmationToken;
  tokens.set(token, record);
  return { token, record };
}
export const isConfirmationToken = (v: unknown): v is ConfirmationToken =>
  typeof v === "object" && v !== null && tokens.has(v);
export const readConfirmationToken = (v: unknown, bindId: symbol) => {
  const r = typeof v === "object" && v !== null ? tokens.get(v) : undefined;
  return r?.bindId === bindId ? r : null;
};
export const attachBoundAuthority = (b: object, a: BoundTokenAuthority) =>
  void authorities.set(b, a);
export const readBoundAuthority = (b: object) => authorities.get(b);
