import { z } from "zod";
import { HOST_RUNTIME_SERVICE_QUERY } from "../contracts/product.ts";
import type { Command } from "./command.ts";
import {
  actorSchema,
  decisionKey,
  decisionKeySchema,
  decisionSetIdSchema,
  decisionSubject,
  decisionSubjectSchema,
  personKeySchema,
  type DecisionKey,
} from "./decision-key.ts";
import { readingNameSchema, readingValueSchema } from "./reading-handle.ts";
import { documentKeySchema } from "./document-key.ts";
import type { ExecutionTarget } from "./target.ts";
import { canonicalRouteInput } from "./route-doc.ts";

export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const fraction = z.number().min(0).max(1);
const ROUNDING = 1e-9;
export const regionSchema = z
  .strictObject({
    left: fraction,
    top: fraction,
    width: fraction.positive(),
    height: fraction.positive(),
  })
  .refine(
    ({ left, top, width, height }) => left + width <= 1 + ROUNDING && top + height <= 1 + ROUNDING,
    "A region stays inside its page or picture: left + width and top + height are at most 1.",
  )
  .describe(
    "The rectangle that backs up the value, as fractions (0 to 1) of the page or picture as displayed, from its top left corner. Needs page, or a picture.",
  );
export type CitationRegion = z.output<typeof regionSchema>;
export interface CellAnchor {
  readonly rowId: string;
  readonly columnKey: string;
}
const described = {
  label: z.string().min(1).optional(),
  page: z.number().int().positive().optional(),
  supports: z.string().min(1).optional(),
  mediaType: z
    .string()
    .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/)
    .optional(),
  region: regionSchema.optional(),
};
const citedShape = z.strictObject({ sha256: sha256Schema, ...described });
type Placed = Pick<z.output<typeof citedShape>, "page" | "region" | "mediaType">;
export const regionHasPlace = ({ region, page, mediaType }: Placed) =>
  !region || page !== undefined || !!mediaType?.startsWith("image/");
const NO_PLACE = "A region needs a page, or a picture (an image/ mediaType).";
export const citationSchema = citedShape.refine(regionHasPlace, NO_PLACE);
export type Citation = z.output<typeof citationSchema>;
const citationSourceSchema = z
  .union([
    z.strictObject({ path: z.string().min(1), sha256: sha256Schema.optional(), ...described }),
    z.strictObject({ text: z.string().min(1), ...described }),
    citedShape,
  ])
  .refine((source) => source.mediaType === undefined || regionHasPlace(source), NO_PLACE);
export type CitationSource = z.output<typeof citationSourceSchema>;
const setOf = <S extends z.ZodType<string>>(item: S, min = 0) =>
  z
    .array(item)
    .min(min)
    .transform((items) => [...new Set(items)].sort());

const basisSchema = z.strictObject({
  inputs: z.array(
    z.strictObject({
      reading: readingNameSchema,
      subject: decisionSubjectSchema.optional(),
      values: z.record(z.string().min(1), readingValueSchema),
    }),
  ),
  covers: setOf(decisionSubjectSchema),
  calc: z.string().min(1),
});
const fingerprintSchema = z.record(
  z.string().min(1),
  readingValueSchema.extend({ tolerance: z.number().nonnegative().optional() }),
);
const common = {
  v: z.literal(1),
  key: decisionKeySchema,
  label: z.string().min(1),
  recordedBy: personKeySchema,
  recordedAt: z.iso.datetime({ precision: 3 }),
  proposedBy: actorSchema,
  acceptedBy: personKeySchema.optional(),
  why: z.string(),
};
const valueSchema = z.strictObject({
  ...common,
  kind: z.literal("value"),
  value: z.json(),
  unit: z.string().min(1).optional(),
  replaces: setOf(sha256Schema),
  basis: basisSchema.optional(),
  fingerprints: z.record(decisionSubjectSchema, fingerprintSchema).optional(),
  citations: z.array(citationSchema).min(1).optional(),
});
const withdrawalSchema = z.strictObject({
  ...common,
  kind: z.literal("withdrawal"),
  replaces: setOf(sha256Schema, 1),
});
export const decisionSchema = z.discriminatedUnion("kind", [valueSchema, withdrawalSchema]);
const stamped = { v: true, recordedBy: true, recordedAt: true, replaces: true } as const;
export const decisionDraftSchema = z.discriminatedUnion("kind", [
  valueSchema.omit(stamped),
  withdrawalSchema.omit(stamped),
]);
export type DecisionDraft = z.output<typeof decisionDraftSchema>;

const place = { folder: z.string().min(1).optional(), set: decisionSetIdSchema.optional() };
const authored = { proposedBy: true, acceptedBy: true } as const;
export const decisionsCommands = {
  "decisions.read": {
    catalogEffect: "Read",
    title: "Read what the team decided",
    finds: [
      "what did we decide",
      "what did we settle on",
      "decided",
      "decision",
      "agreed",
      "why did we",
      "where did that number come from",
      "who decided",
      "ruling",
      "team notes",
      "history of a choice",
    ],
    says: "Read what the team has recorded in a model's decision set, from the shared project folder. Target a document to use its stamped folder and set, or pass folder (the project folder, relative to the shared drive root) and set with Revit closed. For each key (product, cell, ruling, subject, pair) it returns unreplaced personal or accepted decisions as open, newest first, and the newest pending Pea proposal as waiting. A proposal leaves the current judgment in effect until review. contested is true when they give different values; inEffect is the newest, or null when that is a withdrawal. replaces is what to send as saw to decisions.record. heard gives each person's newest recordedAt, which is the only freshness there is: Drive cannot say whether it is still syncing. unusable counts the hash-named files in the folder that are not whole or not a decision yet; above 0, a coworker's decision may still be arriving and this answer is not complete. Pass key to read one. Each value lists its citations; open one in a browser at GET /pe/citations/<sha256>?folder=<folder>&set=<set> (or ?document=<document key>), or read it with pea host call --key http:decisions.citation and a request of {params: {sha256}, query}. A cited document that is missing or does not match its hash is refused. An unreachable folder is refused as decision.folder-unreachable, never answered as empty.",
    needs: "nothing",
    takesDocument: true,
    effect: "query",
    input: z.strictObject({ ...place, key: decisionKeySchema.optional() }),
    dirties: [],
  },
  "decisions.record": {
    catalogEffect: "SessionWrite",
    title: "Record a team decision",
    finds: [
      "write down a decision",
      "record what we decided",
      "log a decision",
      "note for the team",
      "settle",
      "make it official",
      "remember this choice",
    ],
    says: "Record one judgment as a write-once file in the shared project folder, where coworkers see it. decision.kind is 'value' (value, optional unit, basis, fingerprints) or 'withdrawal'. saw is the replaces list decisions.read returned for this key ([] when nothing is open): a person’s record settles those files. Pea’s proposal leaves settled decisions in effect until a person records the result. If the open files in the folder are not exactly saw, nothing is written and the record is refused as decision.stale-view, naming each unseen file, so nobody closes a coworker's value unseen; read it, then record again. The reply carries unusable, as decisions.read does. A value cites its sources in decision.citations, and each is stored beside the decision under its hash before the decision is written. A source is path (a document on this computer; also pass sha256, the hash of the document you read, and a file that has changed since is refused), text (words or JSON you composed, stored as UTF-8), or sha256 alone (a document a decision here already cites). Each may say label, page (counted from 1), region (the rectangle of that page, or of a picture), supports (what it backs up) and mediaType. If any source cannot be read or stored, nothing is recorded. recordedBy is the last Autodesk sign-in this computer saw; a computer that never saw one is refused. An agent's record is proposedBy Pea.",
    needs: "nothing",
    takesDocument: true,
    effect: "command",
    input: z.strictObject({
      ...place,
      decision: z.discriminatedUnion("kind", [
        valueSchema
          .omit(stamped)
          .omit(authored)
          .extend({
            basis: basisSchema.extend({ covers: z.array(decisionSubjectSchema) }).optional(),
            citations: z.array(citationSourceSchema).min(1).optional(),
          }),
        withdrawalSchema.omit(stamped).omit(authored),
      ]),
      saw: z.array(sha256Schema),
      proposedBy: actorSchema.optional(),
    }),
    dirties: [],
  },
  "decisions.seed": {
    catalogEffect: "SessionWrite",
    title: "Copy a decision set into a model",
    finds: ["start decisions", "copy decisions", "seed decisions", "new project decisions"],
    says: "Finish or repeat the copy a model's decision set started from. Target a model whose stamp names the set it was copied from: every whole file in the original's folder that the copy lacks is added, unchanged. It only adds files, so a decision made in the copy since still stands, and anything recorded in the original since comes over too. Returns files (whole in the original, all now in the copy) and skipped. When a file in the original is not whole yet it is refused as decision.copy-incomplete with both counts; run it again once the file has arrived.",
    needs: "project-document",
    effect: "command",
    input: z.strictObject({}),
    dirties: [],
  },
  "decisions.folders": {
    catalogEffect: "SessionWrite",
    title: "List project folders with recorded decisions",
    finds: [
      "project folders",
      "decision folders",
      "which projects",
      "revit closed",
      "shared drive",
    ],
    says: "List the project folders kept open on this computer, so their recorded decisions can be read with Revit closed. Pass open with a project folder (absolute, or relative to the shared drive root) to keep one, or forget with the folder as listed. Each folder answers its sets, to pass to decisions.read with the folder; sets is null when the folder cannot be reached now, which is not the same as nothing decided. Forgetting removes the folder from this list only and deletes no decision.",
    needs: "nothing",
    effect: "command",
    input: z.strictObject({
      open: z.string().min(1).optional(),
      forget: z.string().min(1).optional(),
    }),
    dirties: [],
  },
} as const satisfies Record<string, Command>;
export const CITATIONS_PATH = "/pe/citations";
export const citationPlaceSchema = z.strictObject({
  ...place,
  document: documentKeySchema.optional(),
  [HOST_RUNTIME_SERVICE_QUERY]: z.string().min(1).optional(),
});
export interface CitedIn {
  readonly folder?: string | undefined;
  readonly set?: string | undefined;
  readonly target: ExecutionTarget | null;
}
export const citationUrl = ({ sha256, page }: Citation, { folder, set, target }: CitedIn) => {
  const document = target?.kind === "document" ? target.key : "";
  const at = new URLSearchParams(folder && set ? { folder, set } : { document });
  return `${CITATIONS_PATH}/${sha256}?${at}${page ? `#page=${page}` : ""}`;
};
export const decisionFoldersSchema = z.array(
  z.object({
    folder: z.string(),
    home: z.string().nullable(),
    sets: z.array(decisionSetIdSchema).nullable(),
  }),
);
export type Decision = z.output<typeof decisionSchema>;

export const decisionBytes = (decision: z.input<typeof decisionSchema>): Uint8Array =>
  new TextEncoder().encode(canonicalRouteInput(decisionSchema.parse(decision)));

export function readDecision(
  bytes: Uint8Array,
): { readonly ok: true; readonly decision: Decision } | { readonly ok: false; reason: string } {
  try {
    const parsed = decisionSchema.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    return parsed.success
      ? { ok: true, decision: parsed.data }
      : { ok: false, reason: z.prettifyError(parsed.error) };
  } catch (error) {
    return { ok: false, reason: `not UTF-8 JSON: ${String(error)}` };
  }
}

const sourceRevisionValueSchema = z.strictObject({
  label: z.string().min(1),
  sha256: sha256Schema.optional(),
  supersedes: sha256Schema.optional(),
  revisedValue: z.json().optional(),
  unit: z.string().min(1).optional(),
  supports: z.string().min(1).optional(),
});
const sourceRevisionSchema = z.strictObject({
  label: z.string().min(1),
  sha256: sha256Schema,
  supersedes: sha256Schema.optional(),
  page: z.number().int().positive().optional(),
  region: regionSchema.optional(),
  mediaType: z
    .string()
    .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/)
    .optional(),
  supports: z.string().min(1).optional(),
  revisedValue: z.json().optional(),
  unit: z.string().min(1).optional(),
  recordedAt: z.string().optional(),
  recordedBy: z.string().optional(),
  why: z.string().optional(),
  citation: citationSchema.optional(),
});
export type SourceRevision = z.output<typeof sourceRevisionSchema>;
export type DiscrepancyKind = "sourceChanged" | "contradicted" | "drift";
export interface CitationDiscrepancy {
  readonly kind: DiscrepancyKind;
  readonly cited: Citation;
  readonly revised: SourceRevision;
  readonly citedBasis: string;
  readonly revisedBasis: string;
  readonly summary: string;
}

const SOURCE_REVISION_PRODUCT = "evidence";
const SOURCE_REVISION_CELL = "source";

export const sourceRevisionKey = (label: string): DecisionKey =>
  decisionKey({
    product: SOURCE_REVISION_PRODUCT,
    cell: SOURCE_REVISION_CELL,
    subject: decisionSubject({ keyKind: "name", key: [label] }),
  });

export const isSourceRevisionKey = (key: DecisionKey): boolean =>
  key.product === SOURCE_REVISION_PRODUCT && key.cell === SOURCE_REVISION_CELL;

export function sourceRevisionRecord(input: {
  readonly label: string;
  readonly path?: string;
  readonly text?: string;
  readonly sha256?: string;
  readonly supersedes?: string;
  readonly page?: number;
  readonly region?: CitationRegion;
  readonly mediaType?: string;
  readonly supports?: string;
  readonly revisedValue?: z.input<typeof sourceRevisionValueSchema>["revisedValue"];
  readonly unit?: string;
  readonly why?: string;
}): Extract<
  z.input<(typeof decisionsCommands)["decisions.record"]["input"]>["decision"],
  { kind: "value" }
> {
  const described = {
    label: input.label,
    ...(input.page !== undefined && { page: input.page }),
    ...(input.region !== undefined && { region: input.region }),
    ...(input.mediaType !== undefined && { mediaType: input.mediaType }),
    ...(input.supports !== undefined && { supports: input.supports }),
  };
  const citation: CitationSource =
    input.path !== undefined
      ? {
          path: input.path,
          ...(input.sha256 !== undefined && { sha256: input.sha256 }),
          ...described,
        }
      : input.text !== undefined
        ? { text: input.text, ...described }
        : { sha256: sha256Schema.parse(input.sha256), ...described };
  return {
    kind: "value",
    key: sourceRevisionKey(input.label),
    label: input.label,
    value: {
      label: input.label,
      ...(input.sha256 !== undefined && { sha256: input.sha256 }),
      ...(input.supersedes !== undefined && { supersedes: input.supersedes }),
      ...(input.revisedValue !== undefined && { revisedValue: input.revisedValue }),
      ...(input.unit !== undefined && { unit: input.unit }),
      ...(input.supports !== undefined && { supports: input.supports }),
    },
    ...(input.unit !== undefined && { unit: input.unit }),
    why: input.why ?? `Revised source ${input.label}`,
    citations: [citation],
  };
}

const decisionFileSchema = z.object({ sha256: sha256Schema, decision: decisionSchema });
export type DecisionFile = Readonly<z.output<typeof decisionFileSchema>>;
export const decisionsReadingSchema = z.object({
  problem: z
    .object({ code: z.enum(["no-folder", "unanswered", "unreachable"]), message: z.string() })
    .nullable(),
  decisions: z.array(
    z.object({
      key: decisionKeySchema,
      open: z.array(decisionFileSchema),
      replaces: z.array(sha256Schema),
      contested: z.boolean(),
      inEffect: decisionFileSchema.nullable(),
      waiting: decisionFileSchema.nullish(),
    }),
  ),
  heard: z.array(z.object({ person: personKeySchema, lastRecordedAt: z.string() })),
  unusable: z.number(),
  sourceRevisions: z.array(sourceRevisionSchema).optional(),
});
export type DecisionsReading = z.output<typeof decisionsReadingSchema>;
export type RecordedStanding = DecisionsReading["decisions"][number];

const formatValue = (value: unknown, unit?: string) =>
  [typeof value === "string" ? value : JSON.stringify(value), unit].filter(Boolean).join(" ");

const sameValue = (a: unknown, aUnit: string | undefined, b: unknown, bUnit: string | undefined) =>
  canonicalRouteInput([a, aUnit ?? null]) === canonicalRouteInput([b, bUnit ?? null]);

export function sourceRevisionsOf(
  decisions: readonly RecordedStanding[],
  extra: readonly SourceRevision[] = [],
): readonly SourceRevision[] {
  const byLabel = new Map<string, SourceRevision>();
  for (const entry of decisions) {
    if (!isSourceRevisionKey(entry.key)) continue;
    const active = entry.inEffect?.decision;
    if (active?.kind !== "value") continue;
    const parsed = sourceRevisionValueSchema.safeParse(active.value);
    const citation = active.citations?.[0];
    const sha256 = citation?.sha256 ?? (parsed.success ? parsed.data.sha256 : undefined);
    if (!sha256) continue;
    const label = parsed.success ? parsed.data.label : (citation?.label ?? active.label);
    byLabel.set(label, {
      label,
      sha256,
      ...(parsed.success && parsed.data.supersedes ? { supersedes: parsed.data.supersedes } : {}),
      ...(citation?.page !== undefined ? { page: citation.page } : {}),
      ...(citation?.region !== undefined ? { region: citation.region } : {}),
      ...(citation?.mediaType !== undefined ? { mediaType: citation.mediaType } : {}),
      ...(parsed.success && parsed.data.supports !== undefined
        ? { supports: parsed.data.supports }
        : citation?.supports !== undefined
          ? { supports: citation.supports }
          : {}),
      ...(parsed.success && parsed.data.revisedValue !== undefined
        ? { revisedValue: parsed.data.revisedValue }
        : {}),
      ...(parsed.success && parsed.data.unit !== undefined
        ? { unit: parsed.data.unit }
        : active.unit !== undefined
          ? { unit: active.unit }
          : {}),
      recordedAt: active.recordedAt,
      recordedBy: active.recordedBy,
      why: active.why,
      ...(citation ? { citation } : {}),
    });
  }
  for (const revision of extra) byLabel.set(revision.label, revision);
  return [...byLabel.values()];
}

export function detectCitationDiscrepancies(
  decision: Extract<Decision, { kind: "value" }>,
  revisions: readonly SourceRevision[],
): readonly CitationDiscrepancy[] {
  if (!decision.citations?.length || !revisions.length) return [];
  const discrepancies: CitationDiscrepancy[] = [];
  for (const cited of decision.citations) {
    const revised = revisions.find(
      (candidate) =>
        candidate.supersedes === cited.sha256 ||
        (cited.label !== undefined && candidate.label === cited.label),
    );
    if (!revised) continue;
    const hashChanged = revised.sha256 !== cited.sha256;
    const valueDiffers =
      revised.revisedValue !== undefined &&
      !sameValue(
        decision.value,
        decision.unit,
        revised.revisedValue,
        revised.unit ?? decision.unit,
      );
    const supportsDiffers =
      revised.supports !== undefined &&
      cited.supports !== undefined &&
      revised.supports !== cited.supports;
    if (!hashChanged && !valueDiffers && !supportsDiffers) continue;
    const kind: DiscrepancyKind = hashChanged
      ? valueDiffers || supportsDiffers
        ? "contradicted"
        : "sourceChanged"
      : "drift";
    const citedBasis = [
      formatValue(decision.value, decision.unit),
      cited.supports,
      `${cited.label ?? "document"}${cited.page ? ` p.${cited.page}` : ""} (${cited.sha256.slice(0, 8)})`,
    ]
      .filter(Boolean)
      .join(" · ");
    const revisedBasis = [
      revised.revisedValue !== undefined
        ? formatValue(revised.revisedValue, revised.unit ?? decision.unit)
        : undefined,
      revised.supports,
      `${revised.label}${revised.page ? ` p.${revised.page}` : ""} (${revised.sha256.slice(0, 8)})`,
    ]
      .filter(Boolean)
      .join(" · ");
    const summary =
      kind === "contradicted"
        ? `Cited source ${revised.label} was revised and disagrees with the recorded value. Model and staged work unchanged.`
        : kind === "drift"
          ? `Revised basis for ${revised.label} disagrees with the recorded value. Model and staged work unchanged.`
          : `Cited source ${revised.label} was revised to a new file. Model and staged work unchanged.`;
    discrepancies.push({ kind, cited, revised, citedBasis, revisedBasis, summary });
  }
  return discrepancies;
}
export const standsAsPersons = ({ inEffect }: RecordedStanding) =>
  inEffect?.decision.proposedBy.kind === "person" || inEffect?.decision.acceptedBy !== undefined;
const laterFirst = (a: DecisionFile, b: DecisionFile) =>
  a.decision.recordedAt === b.decision.recordedAt
    ? a.sha256 < b.sha256
      ? 1
      : -1
    : a.decision.recordedAt < b.decision.recordedAt
      ? 1
      : -1;
const says = ({ decision }: DecisionFile) =>
  decision.kind === "value" ? canonicalRouteInput([decision.value, decision.unit ?? null]) : "";

export function standing(filesOfOneKey: readonly DecisionFile[]) {
  const settled = ({ decision }: DecisionFile) =>
    decision.proposedBy.kind === "person" || decision.acceptedBy !== undefined;
  const replaced = (files: readonly DecisionFile[]) =>
    new Set(files.flatMap((file) => file.decision.replaces));
  const agreed = filesOfOneKey.filter(settled);
  const closed = replaced(agreed);
  const superseded = replaced(filesOfOneKey);
  const open = agreed.filter((file) => !closed.has(file.sha256)).sort(laterFirst);
  const proposals = filesOfOneKey
    .filter((file) => !settled(file) && !superseded.has(file.sha256))
    .sort(laterFirst);
  return {
    open,
    waiting: proposals[0] ?? null,
    replaces: [...open, ...proposals].map((file) => file.sha256),
    contested: new Set(open.map(says)).size > 1,
    inEffect: open[0]?.decision.kind === "value" ? open[0] : null,
  };
}
