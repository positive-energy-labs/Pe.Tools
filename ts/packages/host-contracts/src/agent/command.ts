import { z } from "zod";
import { blobRefSchema } from "./blob-ref.ts";
import type { PeRouteId } from "./command-catalog.ts";
import { packageDiagnosticSchema } from "./contribution.ts";
import { documentActTargetSchema, documentMarkSchema } from "./document-key.ts";
import { heldSchema } from "./guards.ts";
import { nativeProcessSchema } from "./native-process.ts";
import type { ActionReadingKey } from "./reading.ts";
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
import { executionTargetSchema, type ExecutionTarget } from "./target.ts";

export const workHandleSchema = z.strictObject({
  key: workKeySchema,
  revision: z.number().int().nonnegative(),
});
export type WorkHandle = z.infer<typeof workHandleSchema>;
export function workHandleForRoute(route: string) {
  const [document, file] = workKeySchema.options;
  const error = `Expected the route:${route} Work handle`;
  return workHandleSchema
    .extend({
      key: isFileWorkRoute(route)
        ? file.refine((key) => key.route === route && key.route === fileWorkRoute(key.file), error)
        : document.extend({ route: z.literal(route, { error }) }),
    })
    .describe(`The route:${route} Work handle { key, revision }.`);
}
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
const directorySnapshotSchema = z.strictObject({
  members: z.array(memberHash),
  diagnostics: z.array(packageDiagnosticSchema),
});
export const sdkInstallationSchema = z.strictObject({
  year: z.string(),
  directory: z.string(),
  image: z.strictObject({ assembly: z.string(), sha256: sha, version: z.string() }),
});
export const consumedSchema = z.discriminatedUnion("kind", [
  observed(
    "work",
    { handle: workHandleSchema, paths: pathsSchema, edits: pathsSchema.optional() },
    jsonValue,
  ),
  observed("member", { pod: z.string(), path: z.string() }, sha.nullable()),
  observed("file", { path: z.string() }, sha.nullable()).extend({ blob: blobRefSchema.optional() }),
  z.strictObject({
    kind: z.literal("document-mark"),
    probe: documentMarkSchema,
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
  heldSchema,
]);
type ActionNeed = import("./capability.ts").CapabilityNeeds;

export interface Command<I = unknown, R = unknown> {
  says: string;
  dirties: readonly ActionReadingKey[];
  needs: ActionNeed;
  principal?: readonly import("./principal.ts").Principal[];
  effect: "query" | "command";
  catalogEffect?: Exclude<import("./catalog.ts").CatalogAxes["effect"], "Unset">;
  via?: { readonly route: PeRouteId };
  input: z.ZodType<I>;
  result?: z.ZodType<R>;
  derivation?: {
    derive(work: unknown, evidence?: unknown): unknown;
    preview?(request: unknown): unknown;
  };
  writeBoundary?: import("./write-intent.ts").WriteBoundaryBinding;
  announce?: true;
  autoAdopt?: true;
  native?: readonly string[];
  target?(input: I): ExecutionTarget;
  work?: {
    route: string;
    optional?: true;
    bind(input: Omit<I, "work">, handle: WorkHandle): I;
  };
}

export function workCommand<S extends z.ZodRawShape, const C extends Command>(
  route: string,
  command: C & { input: z.ZodObject<S> },
  options?: { optional: true },
) {
  const work = { work: workHandleSchema.optional() };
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

export interface Tool<C extends Record<string, Command> = Record<string, Command>> {
  name: string;
  says: string;
  work?: RouteStateSpec<z.ZodType> & { editable: readonly WorkPath[] };
  commands: C;
}
