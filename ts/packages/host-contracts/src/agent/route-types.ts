import { z } from "zod";
import type { RevitDetailSpaceScene } from "../../generated/host-ops.generated.ts";
import type { DocumentKey, SubjectRefCode } from "./subject-ref.ts";
import { subjectRefCodeSchema } from "./subject-ref.ts";
import type { ExecutionTarget } from "./target.ts";
import type { RouteStateSpec, RouteWriteAdmission, WorkKey } from "./route-state.ts";
import type { ResolvedReadDescriptor } from "./native-read-door.ts";

export type Immutable<T> = T extends string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? { readonly [K in keyof T]: Immutable<T[K]> }
      : T;

export type DecodeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export type Many<T> =
  | { readonly kind: "ids"; readonly ids: readonly T[]; readonly active?: T }
  | { readonly kind: "all" };

/** JSON transport decodes against the field schema once at the address boundary. */
export function jsonCodec<S extends z.ZodType>(schema: S) {
  return {
    encode: (value: z.output<S>): string => JSON.stringify(value),
    decode(text: string): DecodeResult<z.output<S>> {
      try {
        const parsed = schema.safeParse(JSON.parse(text));
        return parsed.success
          ? { ok: true, value: parsed.data }
          : { ok: false, reason: "Invalid route value" };
      } catch {
        return { ok: false, reason: "Malformed route value" };
      }
    },
  };
}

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

export type GateWhen = "subject" | { readonly field: string; readonly equals: unknown };

export interface PaneArrangement {
  readonly column?: "start" | "end";
  readonly width?: number;
  readonly minWidth?: number;
  readonly maxWidth?: number;
  readonly fold?: string;
  readonly height?: number;
  readonly when?: GateWhen;
}

export type ReadingState<T> =
  | {
      readonly state: "ready" | "refreshing" | "stale";
      readonly value: Immutable<T>;
      readonly reason?: string;
    }
  | { readonly state: "reading" | "not-yet-run" }
  | { readonly state: "refused"; readonly reason: string };

export type Present<T> = Extract<ReadingState<T>, { value: unknown }>;

export type WorkHistoryEntry<Meta = unknown> = {
  readonly internal?: true;
  readonly id: string;
  readonly press: string;
  readonly label: string;
  readonly by: "human" | "pea";
  readonly at: number;
  readonly state: "applied" | "undone";
} & (
  | { readonly detail: "available"; readonly meta: Immutable<Meta> }
  | { readonly detail: "unavailable" | "none"; readonly meta?: never }
);
export interface WorkHistoryPort<Meta = import("./route-graph.ts").GraphJsonValue> {
  readonly entries: readonly WorkHistoryEntry<Meta>[];
  undo(press?: string): unknown;
  redo(press?: string): unknown;
  revert(press?: string): unknown;
}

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
export type InvocationToken = InvocationBasis;

export interface JournalCommandHandle {
  readonly id: string;
  readonly key: string;
  readonly target: ExecutionTarget;
}

type GeometryCost = Immutable<RevitDetailSpaceScene.Artifact.GeometryCost>;
export type SceneContextRepresentation = RevitDetailSpaceScene.Req.SceneContextRepresentation;
export type GeometryScope =
  | { readonly kind: "subjects"; readonly ids: readonly [SubjectRefCode, ...SubjectRefCode[]] }
  | {
      readonly kind: "subjects";
      readonly ids: readonly [number, ...number[]];
      readonly scope: ScopeToken;
    }
  | { readonly kind: "region"; readonly id: SubjectRefCode }
  | { readonly kind: "family-document"; readonly id: DocumentKey };

export type GeometryRequest<R extends SceneContextRepresentation = "overview"> = {
  readonly native?: {
    readonly operationKey: string;
    readonly input: unknown;
    readonly readingId?: string;
  };
} & (R extends "overview"
  ? {
      readonly representation: "overview";
      readonly subjects: Many<SubjectRefCode>;
      readonly scope: ScopeToken;
    }
  : { readonly representation: R; readonly reach: unknown });

export type GeometryOutcome<T> =
  | {
      readonly kind: "ready";
      readonly value: T;
      readonly representation: SceneContextRepresentation;
      readonly geometryCost: GeometryCost;
    }
  | { readonly kind: "unavailable" | "cancelled"; readonly reason: string };

export interface ResolvedReadKey {
  readonly op: string;
  readonly processIncarnation: string;
  readonly documentLifetime: string;
  readonly sortedKeyInput: string;
  readonly freshnessGeneration: number | string | null;
}
export interface ResolvedRead<T> {
  readonly key: ResolvedReadKey;
  readonly output: z.ZodType<T>;
}
export interface ResolvedGeometryRead<T> extends ResolvedRead<T> {
  readonly descriptor: ResolvedReadDescriptor;
}
export interface RouteDirectoryEntry {
  readonly key: string;
  readonly product?: string;
  readonly directory: import("./route-graph.ts").RouteDirectory;
}
