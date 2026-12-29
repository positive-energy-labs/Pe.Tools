import { z } from "zod";
import { callerSchema } from "./caller.ts";
import {
  previewWords,
  workHandleForRoute,
  workHandleSchema,
  type Command,
  type WorkHandle,
} from "./command.ts";
import { documentMarkSchema } from "./document-key.ts";
import { draftCellSchema } from "./draft.ts";
export type { DocumentMark } from "./document-key.ts";

export const writeIntentSchema = z.record(
  z.string(),
  draftCellSchema(z.record(z.string(), z.json())),
);

export const writeSealSchema = z.object({
  caller: callerSchema,
  requestHash: z.string(),
  work: z.unknown(),
  documentMark: documentMarkSchema,
  incarnation: z.unknown(),
  dependencies: z.string(),
});

const writeResponseSchema = z.object({
  previewOnly: z.boolean(),
  derivedRequest: z.unknown(),
  note: z.string().optional(),
  seal: writeSealSchema,
});
export const writePreviewSchema = writeResponseSchema
  .extend({
    previewOnly: z.literal(true),
    planRefusal: z.string().optional(),
    planRefusalCode: z.string().optional(),
    authoredIntent: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

const writeCommandResultSchema = <R extends z.ZodType = z.ZodObject<{}, z.core.$loose>>(
  result: R = z.looseObject({}) as unknown as R,
) =>
  z.union([
    writePreviewSchema,
    z.intersection(result, writeResponseSchema.extend({ previewOnly: z.literal(false) })),
  ]);

type WorkIntentBinding = {
  route: string;
  key: string;
  derive(work: unknown, request?: unknown): unknown;
};
export const ANY_ROUTE = "*";

export interface WriteBoundaryBinding extends WorkIntentBinding {
  previewKey: string;
  phase: "preview" | "apply";
  synthesized?: boolean;
  preview(request: unknown): unknown;
}

interface WorkIntentOptions {
  derive?: (work: unknown) => unknown;
}

export const workAdmissionSchema = z.strictObject({
  previewRef: z
    .string()
    .min(1)
    .optional()
    .describe("For apply, the exact preview receipt ID you reviewed."),
  work: workHandleSchema,
  readWorks: z.record(z.string(), workHandleSchema).optional(),
});

type Choosing = { readonly choice?: "request" };
type InRequest<D> = D extends { readonly choice: "request"; readonly input: z.ZodObject<infer S> }
  ? S
  : {};
const requestChoice = (key: string, { input, choice }: Command & Choosing) => {
  const shape = choice && input instanceof z.ZodObject ? (input.shape as z.ZodRawShape) : {};
  const says = `${key} takes { ${Object.keys(shape).join(", ")} } in the request, beside work.`;
  const error = ({ input }: { input?: unknown }) => (input === undefined ? says : undefined);
  const named = ([name, field]: [string, any]) => [name, field.clone({ ...field.def, error })];
  return { says, shape: Object.fromEntries(Object.entries(shape).map(named)) };
};

const workWriteInputSchema = <D extends Command>(
  route: string,
  key: string,
  source: D,
  authored: z.ZodType | null,
) => {
  const asked = requestChoice(key, source);
  return z.strictObject(
    {
      ...(asked.shape as InRequest<D>),
      ...workAdmissionSchema.shape,
      work: route === ANY_ROUTE ? workHandleSchema : workHandleForRoute(route),
    },
    {
      error: (issue) => {
        if (issue.code !== "unrecognized_keys") return undefined;
        const unrecognized = `Unrecognized here: ${issue.keys.join(", ")}.`;
        if ((source as Choosing).choice) return `${asked.says} ${unrecognized}`;
        const work = route === ANY_ROUTE ? "the route's Work" : `route:${route} Work`;
        const fields = authored instanceof z.ZodObject ? Object.keys(authored.shape) : issue.keys;
        const where = authored
          ? `stage writeIntent["${key}"].edit = { "value": { ${fields.join(", ")} } } in ${work}`
          : `stage it in ${work}`;
        return `${key} takes a Work handle { work: { key, revision } } and the reviewed previewRef when applying a plan. Its input is read from Work. To set it, ${where}, then send the accepted Work revision. ${unrecognized}`;
      },
    },
  );
};

type IntentEntry<D extends Command> = Omit<D, "input" | "work" | "choice"> & {
  authoredInput: D["input"];
  workIntent: WorkIntentBinding;
  input: ReturnType<typeof workWriteInputSchema<D>>;
  work: { route: string; bind: (input: any, handle: WorkHandle) => any };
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

type Plan<D extends Command> = D extends { readonly writes: unknown }
  ? Omit<D, "writes"> & { readonly writes: Readonly<Record<never, never>> }
  : D;

function intentEntry<D extends Command>(
  source: D,
  route: string,
  intent: WorkIntentBinding,
  cell: boolean,
): IntentEntry<D> {
  const { input: _input, work: _work, choice: _choice, ...metadata } = source as D & Choosing;
  return {
    ...metadata,
    authoredInput: source.input as D["input"],
    workIntent: intent,
    input: workWriteInputSchema(route, intent.key, source, cell ? source.input : null),
    work: { route, bind: (input, handle) => ({ ...input, work: handle }) },
  } as IntentEntry<D>;
}

function bindIntent(
  route: string,
  key: string,
  definition: Command & Choosing,
  options: WorkIntentOptions,
): WorkIntentBinding {
  const derive =
    options.derive ??
    ((work: unknown, request?: unknown) => {
      if (definition.choice) return definition.input.parse(request);
      const staged = (work as { writeIntent?: Record<string, { edit?: { value: unknown } }> })
        .writeIntent?.[key]?.edit?.value;
      if (staged === undefined && !definition.input.safeParse({}).success)
        throw Error(`No ${key} is staged: stage writeIntent["${key}"].edit first.`);
      return definition.input.parse(staged ?? {});
    });
  return { route, key, derive };
}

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

export function workWriteCommands<
  const K extends string,
  const C extends Command,
  const PK extends string = never,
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
  const axes = (definition as { axes?: import("./catalog.ts").CatalogAxes }).axes;
  const previewEffect = axes ? "Read" : "TransactRead";
  const previewDefinition = (options.preview?.definition ?? {
    ...definition,
    catalogEffect: previewEffect,
    ...previewWords(definition),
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
