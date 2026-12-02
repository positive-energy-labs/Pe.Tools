import { historyOf, captureVisit } from "#/route/address-transport";
/** The Situation's document ladder, its picker, and the contexts Chat hands a hosted route. */
import { useRouter } from "@tanstack/react-router";
import { createContext, useContext, useState } from "react";
import {
  machineAttachments,
  type DocumentKey,
  type MachineAttachment,
  type Machine,
  type Reading,
} from "@pe/agent-contracts";
import { useMachineSlice } from "#/machine/use-machine";
import { pidOf } from "#/machine/session";
import { previousOf } from "#/host/resource-state";
import { Ladder } from "./ladder";
import { useShellNavigation } from "#/shell/places-navigation";
import type { RouteHandle } from "./handle";

/**
 * True inside Chat's plugin pane. The pane's target is the thread head's, and Chat's composer head
 * is the one place to change it, so a hosted ladder offers no session or document levels.
 */
const ChatHosted = createContext(false);

/**
 * session › document, read from Machine: titles and pe-revit ids, not GUIDs.
 * A route pick moves only that tool's Place; it never moves a conversation's targets. A lost
 * pin stays its old Work and offers an explicit choice; nothing rebinds it automatically. Chat's
 * composer hands in its own `binding`: a multi-select that toggles the thread's targets.
 */
export function useDocumentLadder(
  handle: RouteHandle<any, any, any, any>,
  onTarget?: () => void,
  binding?: {
    bound: { session: string; key: DocumentKey } | null;
    targets: readonly DocumentKey[];
    bind: (key: DocumentKey, title: string) => void;
  },
) {
  const hosted = useContext(ChatHosted);
  const nav = useShellNavigation();
  const router = useRouter({ warn: false });
  const inventory = useMachineSlice((shared) => {
    const reading = (handle.readings.machine as Reading<Machine> | undefined) ?? shared;
    const observed = previousOf(reading);
    return {
      state: reading.state,
      message: reading.state === "failed" ? reading.message : undefined,
      sessions: (observed ? machineAttachments(observed) : []).map((attachment) => {
        const session = observed?.revit.sessions?.find(
          (s) => s.attachment?.session === attachment.session,
        );
        return {
          ...attachment,
          label:
            session && session.row.case !== "observed-active"
              ? session.row.id
              : `Revit · pid ${attachment.pid}`,
          allowed: session?.row.execution?.allowed === true,
          censusError: session?.holdingsLeg.error,
        };
      }),
      unloaded: (observed?.revit.sessions ?? [])
        .filter(
          (item) =>
            (item.row.case === "observed-active" || item.row.case === "controlled-active") &&
            (item.attachment ? item.attachment.documents === null : item.documents?.length !== 0),
        )
        .map((item) => pidOf(item.row)),
    };
  });
  const { sessions, unloaded } = inventory;
  const name = (attachment: MachineAttachment) =>
    sessions.find((s) => s.session === attachment.session)!.label;
  const resolvedKey =
    handle.resolution.kind === "resolved" && handle.resolution.target.kind === "document"
      ? handle.resolution.target.key
      : null;
  const bound = binding
    ? binding.bound
    : resolvedKey
      ? {
          // The session shown is the one whose roster holds the bound key.
          session:
            sessions.find((s) => s.documents?.some((doc) => doc.key === resolvedKey))?.session ??
            null,
          key: resolvedKey,
        }
      : null;
  const [chosenSession, chooseSession] = useState<string | null>(null);
  const lost = binding ? null : handle.bindingLost;
  const sessionId = chosenSession ?? bound?.session ?? null;
  const session = sessions.find((item) => item.session === sessionId) ?? null;
  const doc = session?.documents?.find((item) => item.key === bound?.key) ?? null;
  const note =
    inventory.state === "failed"
      ? inventory.message
      : inventory.state === "loading" && !sessions.length
        ? "reading sessions…"
        : undefined;
  const pick = (key: string) => {
    if (!sessionId || !session) return;
    const matches = session.documents?.filter((item) => item.key === key) ?? [];
    if (matches.length !== 1) return;
    const [selected] = matches;
    if (!selected?.key) return;
    onTarget?.();
    chooseSession(null);
    if (binding) binding.bind(selected.key, selected.title);
    // A route pick moves the shown Place onto the document (or names it, on a page that is no Place).
    else void nav?.retarget(captureVisit(historyOf(router)), null, selected.key);
  };
  const sessionWord = session ? name(session) : null;
  const notLoaded = "Pe.Tools is not loaded in this Revit. Finish the install, then restart Revit.";
  return {
    sessionWord,
    docWord:
      binding && binding.targets.length > 1
        ? `${binding.targets.length} documents`
        : (doc?.title ?? lost?.title ?? null),
    /** The bound document closed: the document word wears the caution tone. */
    lost: lost != null,
    refusal: null,
    hosted,
    levels: hosted
      ? []
      : [
          {
            key: "session",
            label: sessionWord,
            placeholder: "choose a session",
            options: sessions.map((item) => ({
              id: item.session,
              label: name(item),
              refusal: !item.allowed ? "Runtime ownership is not verified" : undefined,
              sub:
                item.censusError ??
                (item.documents === null ? "documents unknown" : `${item.documents.length} open`),
            })),
            note: note ?? "no Revit answers the host",
            extra: unloaded.length ? (
              <div className="grid gap-1 px-2 py-1">
                {unloaded.map((item) => (
                  <div key={item}>
                    <div className="face-mono">Revit · pid {item}</div>
                    <div aria-disabled="true" data-tone="caution">
                      {notLoaded}
                    </div>
                  </div>
                ))}
              </div>
            ) : undefined,
            picked: (id: string) => id === sessionId,
            pick: chooseSession,
          },
          {
            key: "document",
            label: doc?.title ?? null,
            placeholder: "choose a document",
            options: session
              ? (session.documents ?? []).flatMap((item) =>
                  item.key
                    ? [
                        {
                          id: item.key,
                          label: item.title,
                          sub: item.isFamilyDocument ? "family" : "project",
                        },
                      ]
                    : [],
                )
              : null,
            note: session
              ? session.documents === null
                ? notLoaded
                : "nothing open here"
              : "choose a session first",
            picked: (id: string) => id === doc?.key,
            ...(binding
              ? {
                  multi: true,
                  checked: (id: string) => binding.targets.some((key) => key === id),
                }
              : {}),
            pick,
          },
        ],
  };
}

/** The ladder's picker; hosted in Chat, only the bound document's word. */
export function LadderPicker({
  ladder,
  disabled,
  open,
  onOpenChange,
}: {
  ladder: ReturnType<typeof useDocumentLadder>;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return ladder.hosted ? (
    <span data-tone={ladder.lost ? "caution" : undefined}>{ladder.docWord ?? "no document"}</span>
  ) : (
    <>
      <Ladder
        levels={ladder.levels}
        disabled={disabled}
        caution={ladder.lost}
        open={open}
        onOpenChange={onOpenChange}
      />
    </>
  );
}
