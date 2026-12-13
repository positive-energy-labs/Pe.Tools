import { documentKeySchema, openFenceSchema } from "./document-key.ts";
import { z } from "zod";
import { callerSchema } from "./caller.ts";
import { draftCellSchema } from "./draft.ts";
import { workHandleSchema, workHandleForRoute, type Command, type WorkHandle } from "./command.ts";

/** Operation options are authored cells; suggestions never authorize a write. */
export const writeIntentSchema = z.record(
  z.string(),
  draftCellSchema(z.record(z.string(), z.json())),
);

/**
 * What a plan returns and apply rechecks (ADR 0030 rule 4): the derived request, the consumed Work
 * handles and revisions, the document mark and the dependency hash. The mark is the host's own
 * change mark for the exact document the plan read: a later Revit change moves `changedAt`, a host
 * restart moves `observedSince`, and either one is "plan changed". No separate freshness probe.
 */
export const writeSealSchema = z.object({
  caller: callerSchema,
  requestHash: z.string(),
  work: z.unknown(),
  documentMark: z.object({
    key: documentKeySchema,
    fence: openFenceSchema,
    observedSince: z.number().nullable(),
    changedAt: z.number().nullable(),
  }),
  incarnation: z.unknown(),
  dependencies: z.string(),
});
export type WriteSeal = z.infer<typeof writeSealSchema>;

/** The write boundary owns this envelope for plan and apply alike. */
export const writeResponseSchema = z.object({
  previewOnly: z.boolean(),
  derivedRequest: z.unknown(),
  seal: writeSealSchema,
});
export const writePreviewSchema = writeResponseSchema
  .extend({
    previewOnly: z.literal(true),
    /** A retained review can explain why this Plan grants no Apply authority. */
    planRefusal: z.string().optional(),
    planRefusalCode: z.string().optional(),
    authoredIntent: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

export const writeCommandResultSchema = <R extends z.ZodType = z.ZodObject<{}, z.core.$loose>>(
  result: R = z.looseObject({}) as unknown as R,
) =>
  z.union([
    writePreviewSchema,
    z.intersection(result, writeResponseSchema.extend({ previewOnly: z.literal(false) })),
  ]);

/**
 * Work → authored input, for every Work command: the derivation the host runs before a leaf and the
 * `authoredInput` schema the web stages into Work. It carries no preview and no seal.
 */
export interface WorkIntentBinding {
  /** The Work owner, or `ANY_ROUTE` for a door every route shares (the sheet pair): the handle names the route. */
  route: string;
  key: string;
  derive(work: unknown): unknown;
}
/** A write door bound to no one owner: its input takes any route's Work handle (ADR 0035 rule 3, the sheet pair). */
export const ANY_ROUTE = "*";

/**
 * A ModelWrite is two catalog entries: a plan (a Read, or a TransactRead rehearsal that rolls back;
 * ADR 0030 rule 4) that seals what it would send, and
 * the ModelWrite that rechecks that seal and commits. The mode is the entry, never an input flag
 * (ADR 0028 write boundary rulings): a preview cannot reach a committing leaf by setting a boolean.
 */
export interface WriteBoundaryBinding extends WorkIntentBinding {
  /** The plan entry (Read or rolled-back TransactRead) whose sealed receipt the write rechecks. */
  previewKey: string;
  phase: "preview" | "apply";
  /** True when the preview entry is synthesized from the apply entry and owes no separate body. */
  synthesized?: boolean;
  preview(request: unknown): unknown;
}

interface WorkIntentOptions {
  derive?: (work: unknown) => unknown;
}

/** Host admission context accompanies derived intent, but is never a native DTO field. */
export const workAdmissionSchema = z.strictObject({
  work: workHandleSchema,
  readWorks: z.record(z.string(), workHandleSchema).optional(),
});

/**
 * A Work command takes only its Work handle. A caller that sends the authored fields here is told
 * where they go, in the refusal, so nobody reads this file to learn it.
 */
const workWriteInputSchema = (route: string, key?: string, authored?: z.ZodType | null) =>
  z.strictObject(
    {
      ...workAdmissionSchema.shape,
      work: route === ANY_ROUTE ? workHandleSchema : workHandleForRoute(route),
    },
    {
      error: (issue) => {
        if (issue.code !== "unrecognized_keys" || !key) return undefined;
        const work = route === ANY_ROUTE ? "the route's Work" : `route:${route} Work`;
        const fields = authored instanceof z.ZodObject ? Object.keys(authored.shape) : issue.keys;
        // A command with its own `derive` reads the whole staged Work, not one writeIntent cell.
        const where = authored
          ? `stage writeIntent["${key}"].edit = { "value": { ${fields.join(", ")} } } in ${work}`
          : `stage it in ${work}`;
        return `${key} takes only { work: { key, revision } }; its input is read from Work. To set it, ${where}, then send the accepted Work revision. Unrecognized here: ${issue.keys.join(", ")}.`;
      },
    },
  );

/** Named boundaries keep declaration emit out of the local generic entry closure (TS 6.0.3). */
type IntentEntry<D extends Command> = Omit<D, "input" | "work"> & {
  authoredInput: D["input"];
  workIntent: WorkIntentBinding;
  input: ReturnType<typeof workWriteInputSchema>;
  work: { route: string; bind: (input: unknown, handle: WorkHandle) => { work: WorkHandle } };
};

type WriteEntry<
  D extends Command,
  P extends WriteBoundaryBinding["phase"],
  S extends boolean = false,
> = Omit<IntentEntry<D>, "result" | "writeBoundary"> & {
  result: ReturnType<typeof writeCommandResultSchema<NonNullable<D["result"]>>>;
  derivation: Pick<WriteBoundaryBinding, "derive" | "preview">;
  writeBoundary: WriteBoundaryBinding & { phase: P; synthesized: S };
};

/** A plan commits nothing, so its entry names no home: the homes table cannot list it as a writer. */
type Plan<D extends Command> = D extends { readonly writes: unknown }
  ? Omit<D, "writes"> & { readonly writes: Readonly<Record<never, never>> }
  : D;

/** The Work-derived entry shape both primitives share; `derivation`, `result` and the seal half are theirs. */
function intentEntry<D extends Command>(
  source: D,
  route: string,
  intent: WorkIntentBinding,
  /** The command reads `writeIntent[key]`: its refusal can name that cell's fields. */
  cell: boolean,
): IntentEntry<D> {
  const { input: _input, work: _work, ...metadata } = source;
  return {
    ...metadata,
    authoredInput: source.input as D["input"],
    workIntent: intent,
    input: workWriteInputSchema(route, intent.key, cell ? source.input : null),
    work: { route, bind: (_input: unknown, handle: WorkHandle) => ({ work: handle }) },
  };
}

function bindIntent(
  route: string,
  key: string,
  definition: Command,
  options: WorkIntentOptions,
): WorkIntentBinding {
  const derive =
    options.derive ??
    ((work: unknown) => {
      const staged = (work as { writeIntent?: Record<string, { edit?: { value: unknown } }> })
        .writeIntent?.[key]?.edit?.value;
      // A consumed or never-staged intent reads as a sentence, never as a schema dump.
      if (staged === undefined && !definition.input.safeParse({}).success)
        throw Error(`No ${key} is staged: stage writeIntent["${key}"].edit first.`);
      return definition.input.parse(staged ?? {});
    });
  return { route, key, derive };
}

/**
 * Primitive 1, for every Work command: derive the authored input from Work. A SessionWrite capture
 * is only this; it writes nothing to the model, so it has no preview entry and no seal (ADR 0028).
 */
export function workIntent<const K extends string, const C extends Command>(
  route: string,
  key: K,
  definition: C,
  options: WorkIntentOptions = {},
): { [P in K]: IntentEntry<C> & { derivation: Pick<WorkIntentBinding, "derive"> } } {
  const intent = bindIntent(route, key, definition, options);
  return {
    [key]: {
      ...intentEntry(definition, route, intent, !options.derive),
      derivation: { derive: intent.derive },
    },
  } as {
    [P in K]: IntentEntry<C> & { derivation: Pick<WorkIntentBinding, "derive"> };
  };
}

/**
 * Primitive 2, only for a command whose catalog axis reaches Revit (Effect ModelWrite): the apply
 * entry plus its sealed plan. `command-axes.ts` refuses a boundary on any other axis.
 */
export function workWriteCommands<
  const K extends string,
  const C extends Command,
  const PK extends string = never,
  // A preview shares the apply's derivation, so it must take exactly the apply's input:
  // the constraint refuses a narrower input, the `options` check below a wider one.
  const PC extends Command & { input: C["input"] } = C,
>(
  route: string,
  key: K,
  definition: C,
  options: WorkIntentOptions & {
    preview?: { key: PK; definition: PC } & ([C["input"]] extends [PC["input"]]
      ? unknown
      : { previewInputMustEqualApplyInput: never });
  } = {},
): { [P in K]: WriteEntry<C, "apply", false> } & {
  [P in [PK] extends [never] ? `${K}.preview` : PK]: WriteEntry<
    Plan<PC>,
    "preview",
    [PK] extends [never] ? true : false
  >;
} {
  const intent = bindIntent(route, key, definition, options);
  const derivation = { derive: intent.derive, preview: (request: unknown) => request };
  type PreviewKey = [PK] extends [never] ? `${K}.preview` : PK;
  const previewKey = (options.preview?.key ?? `${key}.preview`) as PreviewKey;
  const entry = <
    D extends Command,
    const P extends WriteBoundaryBinding["phase"],
    const S extends boolean,
  >(
    source: D,
    phase: P,
    synthesized: S,
  ): WriteEntry<D, P, S> => {
    const {
      result: _result,
      writeBoundary: _wb,
      ...metadata
    } = intentEntry(source, route, intent, !options.derive);
    return {
      ...metadata,
      ...(phase === "preview" && "writes" in metadata && { writes: {} }),
      result: writeCommandResultSchema(source.result as NonNullable<D["result"]>),
      derivation,
      writeBoundary: {
        ...intent,
        previewKey: previewKey as string,
        phase,
        synthesized,
        preview: derivation.preview,
      },
    };
  };
  // A Pod entry carries its own axes; its preview inherits them as a Read plan (a Pod cannot rehearse in Revit).
  const axes = (definition as { axes?: import("./catalog.ts").CatalogAxes }).axes;
  const previewEffect = axes ? "Read" : "TransactRead";
  const previewDefinition = (options.preview?.definition ?? {
    ...definition,
    catalogEffect: previewEffect,
    says: `Preview, nothing committed: ${definition.says}`,
    ...(axes ? { axes: { ...axes, effect: previewEffect } } : {}),
  }) as PC;
  return {
    [key]: entry(definition, "apply", false),
    [previewKey]: entry(previewDefinition, "preview", !options.preview),
  } as { [P in K]: WriteEntry<C, "apply", false> } & {
    [P in PreviewKey]: WriteEntry<Plan<PC>, "preview", [PK] extends [never] ? true : false>;
  };
}
