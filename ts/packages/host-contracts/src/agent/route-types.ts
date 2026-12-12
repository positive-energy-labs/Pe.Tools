import { z } from "zod";
import { subjectRefCodeSchema } from "./subject-ref.ts";
import type { ExecutionTarget } from "./target.ts";
import type { RouteStateSpec, RouteWriteAdmission, WorkKey } from "./route-state.ts";

export type Immutable<T> = T extends string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? { readonly [K in keyof T]: Immutable<T[K]> }
      : T;

export type Many<T> =
  | { readonly kind: "ids"; readonly ids: readonly T[]; readonly active?: T }
  | { readonly kind: "all" };

/** A route attention place (a rule, a cell, a thread): route-owned text, never a SubjectRef. */
export const focusSelectionSchema = z
  .array(z.strictObject({ kind: z.literal("focus"), id: z.string().min(1) }))
  .default([]);

/** A subject field holds SubjectRef codes; every id decodes through the one codec. */
export const subjectSchema = (max: number) =>
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("ids"),
      ids: z.array(subjectRefCodeSchema).max(max),
      active: subjectRefCodeSchema.optional(),
    }),
    z.strictObject({ kind: z.literal("all") }),
  ]);

export type ReadingState<T> =
  | {
      readonly state: "ready" | "refreshing" | "stale";
      readonly value: Immutable<T>;
      readonly reason?: string;
    }
  | { readonly state: "reading" | "not-yet-run" }
  | { readonly state: "refused"; readonly reason: string };

export interface EntryContract {
  readonly key: string;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
  readonly axes: import("./catalog.ts").CatalogAxes;
}

export interface HostWorkRegistration {
  spec: RouteStateSpec<z.ZodType>;
  admit?: RouteWriteAdmission;
}

export const workFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);
export type RouteFingerprint = string;

declare const scopeEpoch: unique symbol;
declare const invocationBrand: unique symbol;
declare const causalParentBrand: unique symbol;

export interface ScopeIdentity {
  readonly target: ExecutionTarget | null;
  readonly work: WorkKey | null;
}
export interface ScopeToken {
  readonly identity: ScopeIdentity;
  readonly [scopeEpoch]?: number;
}
export type CausalParentId = string & { readonly [causalParentBrand]: true };
export interface InvocationBasis {
  readonly scope: ScopeToken;
  readonly causalParent?: CausalParentId;
  readonly parent?: CausalParentId;
  readonly [invocationBrand]?: true;
}

export interface JournalCommandHandle {
  readonly id: string;
  readonly key: string;
  readonly target: ExecutionTarget;
}
