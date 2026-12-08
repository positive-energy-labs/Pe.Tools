import { Button } from "@pe/kit/lang/button";
import { useList } from "@pe/kit/lang/collection";
import { ListView } from "@pe/kit/lang/list-view";
import {
  FAMILY_MODEL_SCHEMA,
  FAMILY_PATCH_SCHEMA,
  SCHEDULE_BATCH_SCHEMA,
  SCHEDULE_PROFILE_SCHEMA,
  podMemberCode,
} from "@pe/agent-contracts";
import { useAdmittedSubject } from "@pe/web-kernel/shell/subject";
import { member, type PodsContext, type PodsRosterContext, type PodsView } from "./route.ts";
import { runRow } from "./run-row.tsx";
import { podDiagnostic } from "../route/readable-refusal";

function matchesView(schema: string | null | undefined, view: PodsView): boolean {
  if (view === "all") return true;
  if (view === "schedules" || view === "schedule-capture")
    return Boolean(
      schema?.endsWith(SCHEDULE_PROFILE_SCHEMA) || schema?.endsWith(SCHEDULE_BATCH_SCHEMA),
    );
  return Boolean(schema?.endsWith(FAMILY_MODEL_SCHEMA) || schema?.endsWith(FAMILY_PATCH_SCHEMA));
}

export function Members({ ctx }: { ctx: PodsRosterContext }) {
  const page = ctx.page.read(),
    open = member(page),
    view = page.view,
    value = ctx.value,
    subject = useAdmittedSubject();
  const list = useList({
    value,
    rowsOf: (data) =>
      data.pods.flatMap((pod) =>
        pod.members
          .filter((entry) => matchesView(entry.schema, view))
          .map((entry) => ({ pod, entry })),
      ),
    keyOf: ({ pod, entry }) => `${pod.id}|${entry.path}`,
    search: ({ pod, entry }) => ({ text: [pod.name, entry.path] }),
    groups: { of: ({ pod }) => `${pod.name} · ${pod.version}` },
    scope: view,
    // The roster is the subject list (ADR 0035 rule 1): a pick opens that one member.
    onPick: ({ pod, entry }) => subject?.select([podMemberCode({ pod: pod.id, path: entry.path })]),
  });
  return (
    <>
      {view !== "all" ? (
        <Button
          kind="quiet"
          label="Show all Pod members"
          onClick={() => ctx.page.query({ view: "all" })}
        >
          Filtered: {view} · Show all
        </Button>
      ) : null}
      {value.value?.pods.flatMap((pod) =>
        pod.diagnostics.map((diagnostic, i) => (
          <p key={`${pod.id}:${i}`} role="alert">
            {pod.name}: {podDiagnostic(diagnostic)}
          </p>
        )),
      )}
      <ListView
        aria-label="pod members"
        list={list}
        search="always"
        empty={{
          message: view === "all" ? "No Pod members" : `No ${view} members`,
          exit:
            view === "all"
              ? "Ask Pea to import a Pod .zip with pod.import"
              : "Clear the view filter to see every member",
        }}
        row={({ pod, entry }) => ({
          label: entry.path,
          active: open?.pod === pod.id && open.path === entry.path,
          meta: entry.schema?.split("/").at(-1),
        })}
      />
    </>
  );
}
export function Runs({ ctx }: { ctx: PodsContext }) {
  const read = ctx.page.read(),
    page = { pod: member(read)?.pod ?? "", path: member(read)?.path ?? "", runs: read.runs };
  const list = useList({
    value: ctx.value,
    rowsOf: (data) =>
      data.scope.pod === page.pod && data.scope.path === page.path && data.scope.runs === page.runs
        ? data.runs
        : [],
    keyOf: (run) => run.runId,
    search: (run) => ({ text: [run.runId, run.receipt?.operation, run.receipt?.outcome] }),
    scope: `${page.pod}|${page.path}|${page.runs}`,
  });
  return (
    <>
      <Button
        label="Change run scope"
        onClick={() => ctx.page.query({ runs: page.runs === "pod" ? "member" : "pod" })}
      >
        {page.runs === "pod" ? "whole pod" : "this member"}
      </Button>
      <ListView
        list={list}
        aria-label={page.runs === "pod" ? "the pod's runs" : "this member's runs"}
        empty={{
          message: page.runs === "pod" ? "no runs in this pod" : "no runs for this member",
          exit: "apply a spec or draft from its product route",
        }}
        row={(run) => runRow(run, page.runs, ctx.value.value?.member?.sha256)}
      />
    </>
  );
}
