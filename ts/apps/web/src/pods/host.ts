import * as contracts from "./contract.ts";
import { defineRead, recordFeedDep, type ReadR } from "@pe/host-core/reads";
import { WorkRead, type Refused } from "@pe/host-core";
import { Effect } from "effect";
import {
  feedDep,
  type PodMember,
  type podsValue,
  type podsRosterValue,
} from "@pe/host-contracts/agent";
import { z } from "zod";
import {
  bindFile,
  canonicalRouteInput,
  podMemberFile,
  podsRouteState,
  settingsCandidate,
} from "@pe/host-contracts/agent";

import { podMemberOfPage as member } from "@pe/host-contracts/agent";
import { compositionReadSchema } from "@pe/host-contracts/agent";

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
export const podsReads = (pods: PodReads) => [
  defineRead(contracts.roster, () =>
    recordFeedDep(feedDep.home("pods")).pipe(Effect.andThen(() => pods.list())),
  ),
  defineRead(
    contracts.author,
    Effect.fn("Pods.author")(function* (args) {
      yield* recordFeedDep(feedDep.home("pods"));
      const ref = member(args);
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
      let composition: z.output<typeof compositionReadSchema> | null = null;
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
      } catch {
        /* Invalid saved text stays inspectable in the raw editor. */
      }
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
      // An error blocks the run; a warning or a note is what the run assumes.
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
