import { useMemo } from "react";
import type { z } from "zod";
import { createFileRoute } from "@tanstack/react-router";
import { podMemberFile, podsRouteState, type ExecutionTarget } from "@pe/host-contracts/agent";
import {
  author,
  roster,
  type podsRosterValue,
  type podsValue,
} from "@pe/host-contracts/agent/reads/pods";
import { handle } from "@pe/host-contracts/agent/handle";
import { hostRead } from "@pe/host-contracts/agent/route";
import { Pane, Split } from "@pe/ui/pane";
import { Button, type CommandName } from "@pe/ui/write";
import { podMemberOfCode, GoalBody, MemberBody, MembersBody, RunsBody } from "#/pods/bodies";
import { saveFile } from "#/work/file-editor";
import { useCommand } from "#/work/use-command";
import { useDisplayedRead, useRead, type ReadResult } from "#/work/use-read";
import { WorkRoute, openSet, type WorkSurface, type WorkView } from "#/work/work-route";

const loaded = hostRead(author);
const inventory = hostRead(roster);
type Surface = WorkSurface<"pods", typeof podsRouteState.schema>;

export const Route = createFileRoute("/pods")({ component: PodsRoute });

const memberOf = (member: Surface["place"]["page"]["member"]) =>
  member.kind === "ids" ? podMemberOfCode(member.ids[0]) : null;

function PodsRoute() {
  return (
    <WorkRoute
      route="pods"
      work={{
        schema: podsRouteState.schema,
        restoreLabel: "Restore recorded Pods Work",
        bind: (page) => {
          const member = memberOf(page.member);
          return member ? { file: podMemberFile(member) } : null;
        },
      }}
      screen={usePodsScreen}
    />
  );
}

function usePodsScreen(s: Surface): WorkView {
  const { work, readOnly } = s;
  const { page, patch, target } = s.place;
  const subject = useMemo(
    () => openSet(page.member, (member) => patch({ member }), { multiple: false }).door,
    [page.member, patch],
  );
  const member = useMemo(() => memberOf(page.member), [page.member]);
  const { runs, view } = page;
  const args = { pod: member?.pod ?? "", path: member?.path ?? "", runs };
  const options = { target };
  const catalog = useRead<z.output<typeof podsRosterValue>>(inventory, {}, options);
  const author = useRead<z.output<typeof podsValue>>(loaded, args, options);
  const displayed = useDisplayedRead(author);
  const read = author.data;
  const busy = author.status === "loading";
  const hostTarget: ExecutionTarget = target ?? { kind: "host" };
  const refusal =
    readOnly ??
    (!member ? "Choose a Pod member first" : work.error) ??
    (work.revision === undefined ? "Reading Work…" : null);

  const verbs: PodVerb[] = [
    {
      name: "--pe.pods.open",
      label: "Open saved bytes",
      command: "settings.observe",
      input: () => ({ member, sha256: read?.member?.sha256, replaceEdits: false }),
    },
    {
      name: "--pe.pods.adopt",
      label: "Adopt disk bytes and replace edits",
      command: "settings.observe",
      input: () => ({ member, sha256: read?.member?.sha256, replaceEdits: true }),
    },
    {
      name: "--pe.pods.save",
      label: "Save staged member",
      command: "settings.write",
      refusal: work.doc?.basis ? null : "Open saved bytes before saving",
    },
    {
      name: "--pe.pods.save-new",
      label: "Save as new member",
      command: "settings.write",
      input: () =>
        member
          ? {
              destination: {
                pod: member.pod,
                path: member.path.replace(/(\.json)?$/, `.${crypto.randomUUID()}.json`),
              },
            }
          : {},
    },
  ];

  return {
    ...displayed,
    context: member && (
      <span className="truncate">
        {member.pod} · {member.path}
      </span>
    ),
    status: s.statusOf(
      {
        ...author,
        error: author.error ?? catalog.error,
        status: catalog.status === "loading" ? "loading" : author.status,
      },
      "Loading Pods…",
    ),
    verbs: verbs.map((verb) => (
      <HostVerb
        {...verb}
        key={verb.name}
        target={hostTarget}
        work={work}
        read={author}
        refusal={refusal ?? verb.refusal ?? null}
      />
    )),
    subject,
    panes: (
      <Split
        id="pods-outer"
        axis="row"
        sized={{ side: "start", px: 300 }}
        startSide={{ floor: 220 }}
        start={
          <Pane
            id="pods-members"
            title="Members"
            help="Browse installed Pod members"
            scroll="auto"
            busy={catalog.status === "loading"}
          >
            <MembersBody
              pods={catalog.data?.pods}
              member={member}
              view={view}
              showAll={() => void patch({ view: "all" })}
              select={(code) => subject.select([code])}
            />
          </Pane>
        }
        end={
          <Split
            id="pods-inner"
            axis="row"
            sized={{ side: "end", px: 320 }}
            startSide={{ floor: 180 }}
            endSide={{ floor: 240 }}
            start={
              <Split
                id="pods-center"
                axis="column"
                sized={{ side: "end", px: 240 }}
                endSide={{ floor: 120 }}
                start={
                  <Pane
                    id="pods-sheet"
                    title="Member fields"
                    help="Edit the member’s arbitrary JSON over its saved bytes"
                    scroll="auto"
                    busy={busy}
                  >
                    <MemberBody surface={s} member={member} read={read} />
                  </Pane>
                }
                end={
                  <Pane
                    id="pods-goal"
                    title="Goal"
                    help="See what remains before a run"
                    scroll="auto"
                  >
                    {read && <GoalBody read={read} />}
                  </Pane>
                }
              />
            }
            end={
              <Pane
                id="pods-runs"
                title="Runs"
                help="Inspect member or Pod runs; open one to see its outcome and outputs"
                scroll="auto"
                busy={busy}
                actions={
                  <Button
                    label="Change run scope"
                    onPress={() => void patch({ runs: runs === "pod" ? "member" : "pod" })}
                  >
                    {runs === "pod" ? "whole pod" : "this member"}
                  </Button>
                }
              >
                <RunsBody read={read} scope={runs} />
              </Pane>
            }
          />
        }
      />
    ),
  };
}

interface PodVerb {
  name: CommandName;
  command: "settings.observe" | "settings.write";
  label: string;
  input?: () => Record<string, unknown>;
  refusal?: string | null;
}

function HostVerb(
  p: PodVerb & {
    target: ExecutionTarget;
    work: Surface["work"];
    read: ReadResult<z.output<typeof podsValue>>;
  },
) {
  const cmd = useCommand();
  return (
    <Button
      name={p.name}
      label={p.label}
      refusal={p.refusal}
      act={() =>
        saveFile({
          work: p.work,
          run: (input) => cmd.run(handle(p.command), p.target, { ...p.input?.(), ...input }),
          read: p.read,
          put: ({ member, ...data }, { sha256, rawContent }, over) => ({
            ...data,
            member:
              member && sha256 && member.sha256 === over
                ? { ...member, sha256, content: rawContent }
                : member,
          }),
        })
      }
    />
  );
}
