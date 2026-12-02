import { useAddressVisit, historyOf, captureVisit, type Visit } from "#/route/address-transport";
import type { RegisterRow } from "@pe/agent-contracts";
import { Copy, RotateCcw } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { RunMark, runState } from "@pe/kit/lang/outcome";
import { ProviderMark } from "#/components/lang/provider-mark";
import { EmptyState } from "@pe/kit/lang/empty";
import { Scroll } from "@pe/kit/lang/scroll";
import { useCopy } from "@pe/kit/lib/use-copy";
import { useRouter } from "@tanstack/react-router";
import { SessionRef } from "@pe/agent-contracts/pea-session";
import { sessionPorts } from "#/workbench/session-ports";
import { useSession } from "#/workbench/session-reading";
import { currentRegister, isUnseen, markSeen, useShellCut } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { useDeskDoor } from "#/shell/desk";
import { groupedRuns, runTitle } from "#/shell/register";

export function useOpenRegisterRow(afterOpen?: () => void) {
  const go = useDestination();
  const capture = useAddressVisit();
  const desk = useDeskDoor();
  return (row: RegisterRow, visit?: Visit) => {
    if (row.refusal || (visit && !visit.current())) return;
    if (row.url && !go(row.url, visit ?? capture())) return;
    void markSeen(row).catch(console.error);
    if (row.url) afterOpen?.();
    else desk?.reveal(row.key);
  };
}

const chatRun = (row: RegisterRow) => row.threadId !== null && row.key.startsWith("thread:");

/** A row's state: a chat run draws its run mark; any other row keeps its verb (sent, kept, review),
 *  led by the unread mark when it is unread. No row prints a status word. */
export function RowState({ row, unread }: { row: RegisterRow; unread: boolean }) {
  if (chatRun(row)) return <RunMark state={runState(row.verb, unread)} />;
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {unread ? <RunMark state="unread" /> : null}
      <span className="t-small face-mono truncate">{row.verb}</span>
    </span>
  );
}

export function RegisterRows({
  register,
  focus,
  afterOpen,
}: {
  register: ReturnType<typeof currentRegister>;
  focus?: string | null;
  afterOpen?: () => void;
}) {
  const open = useOpenRegisterRow(afterOpen);
  const { copied, copy } = useCopy();
  if (!register)
    return (
      <EmptyState story="scope" exit="wait for the host">
        Reading the Register…
      </EmptyState>
    );
  return groupedRuns(register).map(({ group, name, rows }) => (
    <section key={group} data-tt-group="" aria-label={name}>
      <div data-tt-head="">
        <b>{name}</b>
      </div>
      {rows.map((row) => {
        const unread = isUnseen(register, row);
        const detail = row.visibleDetail ?? row.says;
        const raw = row.detail;
        const resume = row.act?.kind === "resume" ? row.act.threadId : null;
        const focused = focus === row.key;
        return (
          <div key={row.key} data-run-row="" data-unread={unread || undefined} data-row={row.key}>
            <Button
              kind="quiet"
              label={runTitle(row)}
              reason={row.detail}
              refusal={row.refusal}
              onClick={() => open(row)}
            >
              <span className="min-w-0 truncate">{runTitle(row)}</span>
            </Button>
            <RowState row={row} unread={unread} />
            {chatRun(row) && row.where ? (
              <ProviderMark harness={row.where} />
            ) : (
              <span className="min-w-0 truncate">{row.where}</span>
            )}
            <span className="flex min-w-0 items-center">
              {detail && (
                <span className={focused ? "min-w-0 break-words" : "min-w-0 truncate"}>
                  {detail}
                </span>
              )}
              {resume ? (
                <ResumeThread
                  id={resume}
                  title={runTitle(row)}
                  onSent={(visit) => open(row, visit)}
                />
              ) : (
                raw && (
                  <Button
                    kind="quiet"
                    icon={Copy}
                    label={copied ? "Copied the details" : "Copy the details"}
                    onClick={() => void copy(raw)}
                  />
                )
              )}
            </span>
          </div>
        );
      })}
    </section>
  ));
}

function ResumeThread({
  id,
  title,
  onSent,
}: {
  id: string;
  title: string;
  onSent: (visit: Visit) => void;
}) {
  const history = historyOf(useRouter());
  const session = SessionRef.make(id);
  const reading = useSession(session);
  const prompt =
    reading.state === "ready"
      ? reading.observation.items.findLast((item) => item.kind === "user")
      : undefined;
  return (
    <Button
      kind="quiet"
      icon={RotateCcw}
      label={`Resume ${title}`}
      refusal={prompt ? null : "The last message is unavailable."}
      onPress={async () => {
        if (!prompt) return;
        const visit = captureVisit(history);
        const { text, attachments, context } = prompt;
        const outcome = await sessionPorts.agent.send({
          session,
          delivery: { kind: "send" },
          draftRevision: crypto.randomUUID(),
          text,
          attachments,
          context,
        });
        if (!outcome.ok) throw Error(outcome.detail);
        onSent(visit);
      }}
    />
  );
}

export function RegisterTray() {
  const register = currentRegister(useShellCut());
  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-label="Activity">
      <Scroll className="flex-1 px-(--gutter)">
        <RegisterRows register={register} />
        {register && !register.rows.length && (
          <EmptyState story="scope" exit="return to your thread">
            Nothing open
          </EmptyState>
        )}
      </Scroll>
    </div>
  );
}
