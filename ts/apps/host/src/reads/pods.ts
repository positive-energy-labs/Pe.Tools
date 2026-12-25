import {
  author,
  podProductSchema,
  product,
  roster,
  type podsValue,
  type podsRosterValue,
} from "@pe/host-contracts/agent/reads/pods";
import { contract } from "@pe/host-contracts/agent/handle";
import { checkInputs, Readings, type ConsumedReading } from "@pe/host-core/readings";
import { defineRead, recordFeedDep, type ReadR } from "@pe/host-core/reads";
import { RequestIdentity, WorkRead, type Refused } from "@pe/host-core";
import { Effect } from "effect";
import { z } from "zod";
import {
  bindFile,
  canonicalRouteInput,
  decisionSchema,
  documentKeySchema,
  feedDep,
  inputsCheckSchema,
  parseContributionKey,
  podMemberFile,
  podMemberSchema,
  podsRouteState,
  readingNameSchema,
  settingsCandidate,
  type DocumentKey,
  type PodMember,
  type ReadingName,
} from "@pe/host-contracts/agent";
import { podProducts } from "../pod-index.ts";

const answerSchema = podProductSchema.unwrap().shape.publishes.valueType.shape.answer.unwrap();
const reading = contract("readings.value", {
  input: z.object({ name: readingNameSchema, document: documentKeySchema }),
  data: answerSchema,
  uses: [],
  subject: "None",
});
const review = contract("readings.check", {
  input: z.object({
    document: documentKeySchema,
    bases: z.array(decisionSchema.options[0].shape.basis.unwrap().nullable()),
  }),
  data: z.array(inputsCheckSchema.nullable()),
  uses: [],
  subject: "None",
});
type Result<A> = Effect.Effect<A, Refused, ReadR>;
type Value = z.output<typeof podsValue>;
interface PodReads {
  list(): Result<z.output<typeof podsRosterValue>>;
  member(ref: PodMember): Result<{ content: string; sha256: string }>;
  compose(
    ref: PodMember & { content: string },
  ): Result<NonNullable<Value["composition"]>["result"]>;
  runs(args: { pod: string; path?: string }): Result<{ runs: Value["runs"] }>;
}
const consume = Effect.fn("Pods.consume")(function* (name: ReadingName, document: DocumentKey) {
  const { caller } = yield* RequestIdentity;
  const pod = caller.kind === "page" && parseContributionKey(caller.page)?.packageId;
  if (pod && !name.startsWith(`${pod}.`)) {
    yield* recordFeedDep(feedDep.home("pods"));
    const consumes = podProducts().find(({ product }) => product.id === pod)?.product.consumes;
    if (!consumes?.includes(name))
      return {
        ok: false as const,
        reason: `pod.json of '${pod}' does not declare that it consumes '${name}'.`,
      };
  }
  return yield* (yield* Readings).consume(name, document);
});
const answerOf = Effect.fn("Pods.reading")(function* (name: ReadingName, document: DocumentKey) {
  const read = yield* consume(name, document);
  return read.ok
    ? {
        ok: read.ok,
        fields: read.declaration.fields,
        rows: [...read.rows].map(([subject, row]) => ({
          subject,
          label: row.label,
          values: { ...row.values },
          ...(row.facts && { facts: { ...row.facts } }),
        })),
        ...(read.modelChanged && { modelChanged: read.modelChanged }),
      }
    : read;
});
const reviewOf = Effect.fn("Pods.review")(function* ({
  document,
  bases,
}: z.output<typeof review.input>) {
  const current = new Map<ReadingName, ConsumedReading>();
  for (const { reading } of bases.flatMap((basis) => basis?.inputs ?? []))
    if (!current.has(reading)) current.set(reading, yield* consume(reading, document));
  return bases.map((basis) => {
    if (!basis) return null;
    const check = checkInputs(basis, current);
    const old = basis.inputs.find(({ reading }) => {
      const read = current.get(reading);
      return read?.ok && read.modelChanged;
    });
    return check.state === "unchanged" && old
      ? {
          state: "cant-check" as const,
          reason: `the model changed after ${old.reading} was read`,
        }
      : check;
  });
});
export const podsReads = (pods: PodReads) => [
  defineRead(reading, ({ name, document }) => answerOf(name, document)),
  defineRead(review, reviewOf),
  defineRead(
    product,
    Effect.fn("Pods.product")(function* ({ pod, document }) {
      yield* recordFeedDep(feedDep.home("pods"));
      const held = podProducts().find((one) => one.product.id === pod)?.product;
      if (!held) return null;
      const publishes: NonNullable<z.output<typeof podProductSchema>>["publishes"] = {};
      for (const [key, declaration] of Object.entries(held.publishes ?? {})) {
        const name = key as ReadingName;
        const answer: z.output<typeof answerSchema> | undefined =
          document && (yield* answerOf(name, document));
        publishes[name] = { ...declaration!, ...(answer && { answer }) };
      }
      return {
        cells: Object.fromEntries(
          Object.entries(held.cells).map(([name, { domain, per, label = name, recordable }]) => [
            name,
            {
              per: per === "subject" ? per : ("route" as const),
              label,
              ...(domain.kind === "number" && { unit: domain.unit }),
              record: recordable === true,
              kind: domain.kind,
              ...(domain.kind === "enum" &&
                Array.isArray(domain.choices) && {
                  choices: domain.choices.map(({ value }) => value),
                }),
            },
          ]),
        ),
        publishes,
        consumes: held.consumes ?? [],
      };
    }),
  ),
  defineRead(roster, () => pods.list()),
  defineRead(
    author,
    Effect.fn("Pods.author")(function* (args) {
      const ref = podMemberSchema.safeParse({ pod: args.pod, path: args.path }).data ?? null;
      const selected = ref?.path.endsWith(".json")
        ? { member: ref, ...(yield* pods.member(ref)) }
        : null;
      const file = ref ? podMemberFile(ref) : null;
      const stored = file ? yield* (yield* WorkRead).get(bindFile(file)) : null;
      const work = stored?.doc ? podsRouteState.schema.parse(stored.doc) : null;
      const same =
        file !== null &&
        work?.basis != null &&
        canonicalRouteInput(work.basis.file) === canonicalRouteInput(file);
      const draft =
        same && work?.basis
          ? settingsCandidate(work.basis.rawContent, work.fields)
          : (selected?.content ?? "");
      let composition: Value["composition"] = null;
      let json = false;
      let schemaRef: string | null = null;
      try {
        const parsed: unknown = JSON.parse(draft);
        json = true;
        if (
          parsed &&
          typeof parsed === "object" &&
          "$schema" in parsed &&
          typeof parsed.$schema === "string"
        )
          schemaRef = parsed.$schema;
      } catch {}
      if (ref && selected && json)
        composition = {
          member: ref,
          draft,
          result: yield* pods.compose({ ...ref, content: draft }),
        };
      const staged = same
        ? Object.values(work?.fields ?? {}).filter((cell) => cell.edit).length
        : 0;
      const says = (id: string, text: string) => ({ id, says: text, resolver: "person" as const });
      const issues = (composition?.result.diagnostics ?? []).map((issue, i) => [i, issue] as const);
      const unresolved = !ref
        ? [says("member", "Pick a member to read its Goal")]
        : !ref.path.endsWith(".json")
          ? [says("source", `${ref.path} is source, not a JSON spec`)]
          : [
              ...(json ? [] : [says("json", "The draft is not JSON; a run cannot read it")]),
              ...issues
                .filter(([, issue]) => issue.severity === "error")
                .map(([i, issue]) => says(`issue:${i}`, `${issue.path || "/"}: ${issue.message}`)),
              ...(staged
                ? [
                    says(
                      "save",
                      `Save ${staged} staged edit${staged === 1 ? "" : "s"}; a run reads the saved bytes`,
                    ),
                  ]
                : []),
            ];
      return {
        unresolved,
        assumed: issues
          .filter(([, issue]) => issue.severity !== "error")
          .map(([i, issue]) => says(`issue:${i}`, `${issue.path || "/"}: ${issue.message}`)),
        next: unresolved[0] ?? null,
        inputs: [],
        result:
          unresolved.length || !ref
            ? { kind: "estimate" as const, value: null, sources: [] }
            : { kind: "complete" as const, value: `${ref.path} is ready to run` },
        scope: args,
        member: selected,
        work,
        draft,
        composition,
        schemaRef,
        runs: args.pod
          ? (yield* pods.runs({
              pod: args.pod,
              ...(args.runs === "member" && ref ? { path: ref.path } : {}),
            })).runs
          : [],
      };
    }),
  ),
];
