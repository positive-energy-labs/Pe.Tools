import { sameReceiptWork } from "./receipt-work.ts";
import { documentActTargetSchema, documentKeySchema } from "./document-key.ts";
import type { retainedConsumedSchema, retainedRefusalSchema } from "./receipt-evidence.ts";
import { blobRefSchema } from "./blob-ref.ts";
import { z } from "zod";
import type { GraphJsonValue } from "./route-graph.ts";
import {
  bindFile,
  bindWork,
  fileWorkRoute,
  isFileWorkRoute,
  workKeySchema,
  type RouteStateSpec,
  type WorkKey,
} from "./route-state.ts";
import type { ActionReadingKey } from "./reading.ts";
import { executionTargetSchema, type ExecutionTarget } from "./target.ts";
import { nativeProcessSchema } from "./native-process.ts";
import { packageDiagnosticSchema } from "./contribution.ts";
import { heldSchema } from "./guards.ts";
import type { PeApiSchemas, PeRouteTable } from "../pe-api.ts";
type CommandRouteId = keyof PeRouteTable<PeApiSchemas>;

export const workHandleSchema = z.strictObject({
  key: workKeySchema,
  revision: z.number().int().nonnegative(),
});
export type WorkHandle = z.infer<typeof workHandleSchema>;
/** A command's primary Work owner is part of its wire contract, for every binding. */
export function workHandleForRoute(route: string) {
  const [document, file] = workKeySchema.options;
  const error = `Expected the route:${route} Work handle`;
  // A route's Work is a document's or a file's, never either: the other arm refuses here.
  return workHandleSchema
    .extend({
      key: isFileWorkRoute(route)
        ? file.refine((key) => key.route === route && key.route === fileWorkRoute(key.file), error)
        : document.extend({ route: z.literal(route, { error }) }),
    })
    .describe(`The route:${route} Work handle { key, revision }.`);
}
/** The stored Work identity and revision, without fields from its carrier request. */
export function workHandle(scope: WorkKey, revision: number): WorkHandle {
  const key =
    scope.binding === "document" ? bindWork(scope.route, scope.target) : bindFile(scope.file);
  return { key: workKeySchema.parse(key), revision };
}
export type WorkPath = readonly (string | number)[];
export const workPathSchema = z.array(z.union([z.string(), z.number()]));
const pathsSchema = z.array(workPathSchema);
const observed = <K extends string, P extends z.ZodRawShape, E extends z.ZodType>(
  kind: K,
  probe: P,
  expected: E,
) => z.strictObject({ kind: z.literal(kind), probe: z.strictObject(probe), expected });
const sha = z.string();
const memberHash = z.strictObject({ path: z.string(), sha256: sha });
const jsonValue: z.ZodType<GraphJsonValue> = z.json();
export const directorySnapshotSchema = z.strictObject({
  members: z.array(memberHash),
  diagnostics: z.array(packageDiagnosticSchema),
});
export const sdkInstallationSchema = z.strictObject({
  year: z.string(),
  directory: z.string(),
  image: z.strictObject({ assembly: z.string(), sha256: sha, version: z.string() }),
});
/** A typed serializable locator plus the value observed there. No second resource identity. */
export const consumedSchema = z.discriminatedUnion("kind", [
  observed(
    "work",
    { handle: workHandleSchema, paths: pathsSchema, edits: pathsSchema.optional() },
    jsonValue,
  ),
  // A member fact carries its sha alone: the gate compares `expected`, and no reader needs the bytes
  // (K2). A file keeps the `blob` its admission retained (cdb265c9).
  observed("member", { pod: z.string(), path: z.string() }, sha.nullable()),
  observed("file", { path: z.string() }, sha.nullable()).extend({ blob: blobRefSchema.optional() }),
  // A read names when it was taken; a sealed write names the mark its plan sealed (ADR 0030 rule 4),
  // so the journal's dispatch probe and the seal share one authority, never a second wall clock.
  z.strictObject({
    kind: z.literal("document-mark"),
    probe: z.union([
      z.strictObject({ key: documentKeySchema, takenAt: z.string() }),
      z.strictObject({
        key: documentKeySchema,
        sealed: z.strictObject({
          observedSince: z.number().nullable(),
          changedAt: z.number().nullable(),
        }),
      }),
    ]),
    expected: z.literal(true),
  }),
  observed(
    "incarnation",
    { target: executionTargetSchema, process: nativeProcessSchema },
    z.literal(true),
  ),
  observed("receipt", { id: z.string(), key: z.string() }, z.literal(true)),
  observed(
    "capture",
    {
      blob: blobRefSchema,
      origin: z.strictObject({ kind: z.literal("url"), url: z.url() }),
      capturedAt: z.string(),
    },
    sha,
  ),
  observed(
    "census",
    { session: z.string(), process: nativeProcessSchema.optional() },
    z.array(documentActTargetSchema),
  ),
  observed("directory", { path: z.string() }, directorySnapshotSchema),
  observed(
    "catalog",
    {},
    z.array(z.strictObject({ id: z.string(), members: z.array(memberHash) })),
  ),
  observed("sdk-installation", { year: z.string() }, sdkInstallationSchema),
  observed("sdk-idle", {}, z.literal(true)),
]);
export type Consumed = z.infer<typeof consumedSchema>;
export const claimSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("receipt"), id: z.string() }),
  z.strictObject({ kind: z.literal("session-slot"), selector: z.unknown() }),
  z.strictObject({ kind: z.literal("reconciliation"), id: z.string() }),
]);
export type Claim = z.infer<typeof claimSchema>;
export const commandRefusalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("invalid") }),
  z.strictObject({ kind: z.literal("stale_revision"), handle: workHandleSchema, live: z.number() }),
  z.strictObject({ kind: z.literal("stale"), consumed: z.array(consumedSchema) }),
  z.strictObject({ kind: z.literal("claimed"), claim: claimSchema, by: z.string() }),
  z.strictObject({ kind: z.literal("run"), code: z.string(), message: z.string() }),
  z.strictObject({ kind: z.literal("trust"), code: z.string(), message: z.string() }),
  z.strictObject({ kind: z.literal("domain"), code: z.string(), message: z.string() }),
  // A guarded act (ADR 0038): not done, waiting on the person. Never a person's refusal.
  heldSchema,
]);
export type CommandRefusal = z.infer<typeof commandRefusalSchema>;
export function commandCounts(
  rows: readonly { state: import("./action-receipts.ts").ActionReceipt["state"] }[],
) {
  const counts = { completed: 0, failed: 0, cancelled: 0, running: 0, unresolved: 0 };
  for (const row of rows) {
    switch (row.state) {
      case "succeeded":
        counts.completed++;
        break;
      case "failed":
        counts.failed++;
        break;
      case "cancelled":
        counts.cancelled++;
        break;
      case "running":
        counts.running++;
        break;
      case "unknown":
      case "incomplete":
        counts.unresolved++;
        break;
      default: {
        const unhandled: never = row.state;
        throw new TypeError(`Unknown command state ${unhandled}`);
      }
    }
  }
  return counts;
}
export type CommandCounts = ReturnType<typeof commandCounts>;
export type ActionNeed = import("./capability.ts").CapabilityNeeds;

/** A portable operation contract. Execution belongs to the host journal. */
export interface Command<I = unknown, R = unknown> {
  says: string;
  dirties: readonly ActionReadingKey[];
  needs: ActionNeed;
  principal?: readonly import("./principal.ts").Principal[];
  /** Execution category; catalogEffect is the mutation scope. */
  effect: "query" | "command";
  /** Local scope; absent only when native leaves own the effect. */
  catalogEffect?: Exclude<import("./catalog.ts").CatalogAxes["effect"], "Unset">;
  via?: { readonly route: CommandRouteId };
  input: z.ZodType<I>;
  result?: z.ZodType<R>;
  /** Executable hooks, shared with the host write boundary; never unresolved symbol names. */
  derivation?: {
    derive(work: unknown, evidence?: unknown): unknown;
    /** Only a sealed Work write previews; a SessionWrite capture has none. */
    preview?(request: unknown): unknown;
  };
  announce?: true;
  /** Trusted semantic eligibility for once-per-Work automatic baseline adoption. */
  autoAdopt?: true;
  /** Native implementation keys hidden when the semantic command owns the callable path. */
  native?: readonly string[];
  target?(input: I): ExecutionTarget;
  work?: {
    route: string;
    optional?: true;
    bind(input: Omit<I, "work">, handle: WorkHandle): I;
  };
}

export function receiptsForWork<
  R extends {
    consumes: z.output<typeof retainedConsumedSchema>[];
    refusal?: z.output<typeof retainedRefusalSchema>;
  },
>(rows: readonly R[], key: import("./route-state.ts").WorkKey): R[] {
  const matches = (items: z.output<typeof retainedConsumedSchema>[]) =>
    items.some((item) => item.kind === "work" && sameReceiptWork(item.probe.handle.key, key));
  return rows.filter(
    (row) =>
      matches(row.consumes) ||
      (row.refusal?.kind === "stale_revision" && sameReceiptWork(row.refusal.handle.key, key)) ||
      (row.refusal?.kind === "stale" && matches(row.refusal.consumed)),
  );
}

export function busyForWork<R extends { consumes: Consumed[]; state: string }>(
  rows: readonly R[],
  key: import("./route-state.ts").WorkKey,
): R[] {
  return receiptsForWork(rows, key).filter((row) =>
    ["running", "unknown", "incomplete"].includes(row.state),
  );
}

/** Expand the declared locations without interpreting a user's property names as cell metadata. */
export function editableCells(
  doc: unknown,
  paths: readonly WorkPath[],
): { path: (string | number)[]; cell: import("./draft.ts").CellLike }[] {
  const cells: ReturnType<typeof editableCells> = [];
  const visit = (value: unknown, parts: WorkPath, path: (string | number)[]) => {
    if (!parts.length) {
      if (value !== null && typeof value === "object")
        cells.push({ path, cell: value as import("./draft.ts").CellLike });
      return;
    }
    if (value === null || typeof value !== "object") return;
    const [part, ...rest] = parts;
    if (part === "*")
      for (const key of Object.keys(value))
        visit((value as Record<string, unknown>)[key], rest, [...path, key]);
    else visit((value as Record<string | number, unknown>)[part!], rest, [...path, part!]);
  };
  for (const path of paths) visit(doc, path, []);
  return cells;
}

export function workCounts(doc: unknown, paths: readonly WorkPath[]) {
  const cells = editableCells(doc, paths).map((entry) => entry.cell);
  return {
    unfinished: cells.filter((cell) => cell.edit != null).length,
  };
}

/** Explicit association, shared by the browser binder and host discovery. */
export function workCommand<S extends z.ZodRawShape, const C extends Command>(
  route: string,
  command: C & { input: z.ZodObject<S> },
  options?: { optional: true },
) {
  const work = { work: workHandleSchema.optional() };
  // Leaf contracts reserve `work` for this binder; safeExtend also retains their refinements.
  const input = command.input.safeExtend(
    work as z.SafeExtendShape<S, typeof work> & Partial<Record<keyof S, z.core.SomeType>>,
  );
  return {
    ...command,
    input,
    work: {
      route,
      ...(options?.optional ? { optional: true as const } : {}),
      bind: (value: Omit<z.infer<typeof input>, "work">, handle: WorkHandle) => ({
        ...value,
        work: handle,
      }),
    },
  };
}

/** Work remains mutable revisioned state; commands retain immutable intent separately. */
export interface Tool<C extends Record<string, Command> = Record<string, Command>> {
  name: string;
  says: string;
  work?: RouteStateSpec<z.ZodType> & { editable: readonly WorkPath[] };
  commands: C;
}
