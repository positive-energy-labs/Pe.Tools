import type { ReactNode } from "react";
import type { RegisterRow } from "@pe/agent-contracts";
import { Copy, RotateCcw } from "lucide-react";
import { Button } from "@pe/kit/lang/button";
import { EmptyState } from "@pe/kit/lang/empty";
import { Scroll } from "@pe/kit/lang/scroll";
import { useCopy } from "@pe/kit/lib/use-copy";
import { peClient } from "#/host/pe-client";
import { currentRegister, isUnseen, markSeen, useShellCut } from "#/navigation/notice-feed";
import { useDestination } from "#/navigation/state";
import { useDeskDoor } from "#/shell/desk";
import { groupedRuns, runTitle } from "#/shell/register";

export function useOpenRegisterRow(afterOpen?: () => void) {
  const go = useDestination();
  const desk = useDeskDoor();
  return (row: RegisterRow) => {
    if (row.refusal) return;
    if (row.url && !go(row.url)) return;
    void markSeen(row.key, row.revision).catch(console.error);
    if (row.url) afterOpen?.();
    else desk?.reveal(row.key);
  };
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
              {unread && (
                <span data-unread-word="" className="t-small">
                  Unread
                </span>
              )}
            </Button>
            <span className="t-small face-mono">{row.verb}</span>
            <span className="min-w-0 truncate">{row.where}</span>
            <span className="flex min-w-0 items-center">
              {detail && (
                <span className={focused ? "min-w-0 break-words" : "min-w-0 truncate"}>
                  {detail}
                </span>
              )}
              {resume ? (
                <Button
                  kind="quiet"
                  icon={RotateCcw}
                  label={`Resume ${runTitle(row)}`}
                  onPress={async () => {
                    await resumeThread(resume);
                    open(row);
                  }}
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

async function resumeThread(id: string) {
  const body = await peClient.call("thread.get", { params: { id } });
  const turn = body.events.findLast((event) => event.kind === "prompt");
  if (turn?.kind !== "prompt") throw Error("This thread has no turn to resume.");
  await peClient.call("thread.prompt", {
    params: { id },
    body: {
      id: crypto.randomUUID(),
      text: turn.text,
      attachments: turn.attachments,
      mentions: turn.mentions,
    },
  });
}

export function RegisterTray({ head }: { head?: ReactNode }) {
  const register = currentRegister(useShellCut());
  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-label="Activity">
      {head}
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
