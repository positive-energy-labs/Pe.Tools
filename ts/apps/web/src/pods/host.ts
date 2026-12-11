import * as contracts from "./contract.ts";
import { body } from "@pe/host-internal/read-graph";
import { workRead } from "@pe/host-internal/reads/work";
import { z } from "zod";
import {
  bindFile,
  canonicalRouteInput,
  podMemberFile,
  podsRouteState,
  settingsCandidate,
} from "@pe/host-contracts/agent";

import { localRead } from "@pe/host-internal/reads/local";
import { podMemberOfPage as member } from "@pe/host-contracts/agent";
import { compositionReadSchema } from "@pe/host-contracts/agent";

export const reads = {
  roster: body(contracts.roster, async function (ctx) {
    return { pods: (await ctx.read(localRead("pod.list"), {})).pods };
  }),
  author: body(contracts.author, async function (ctx, args) {
    const ref = member(args);
    const selected = ref?.path.endsWith(".json")
      ? { member: ref, ...(await ctx.read(localRead("pod.member.read"), ref)) }
      : null;
    const file = ref ? podMemberFile(ref) : null;
    const stored = file
      ? await ctx.read(workRead("pods", podsRouteState.schema), bindFile(file))
      : null;
    const work = stored?.doc ?? null;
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
        result: await ctx.read(localRead("pod.member.compose"), { ...ref, content: draft }),
      };
    const staged = same ? Object.values(work?.fields ?? {}).filter((cell) => cell.edit).length : 0;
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
        ? (
            await ctx.read(localRead("pod.runs"), {
              pod: args.pod,
              ...(args.runs === "member" && ref ? { path: ref.path } : {}),
            })
          ).runs
        : [],
    };
  }),
};
