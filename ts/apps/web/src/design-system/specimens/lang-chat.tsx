import { SessionList } from "#/chat/threads-sidebar";
import { DateTime } from "effect";
import { SessionRef, type SessionRow } from "@pe/agent-contracts/pea-session";
import {
  Composer,
  ComposerFrame,
  ConversationBody,
  MessageBubble,
  MessageHead,
  ToolStatus,
} from "#/components/lang/conversation";
import { ArrowUp, FileText, GitFork, Paperclip } from "lucide-react";
import { Thumb } from "@pe/kit/lang/thumb";
import { Button } from "@pe/kit/lang/button";
import { Switcher } from "@pe/kit/lang/switcher";
import { Pane } from "@pe/kit/lang/pane";
import { SpecimenFrame } from "./recipe-grid";

const minutesAgo = (minutes: number) => DateTime.makeUnsafe(Date.now() - minutes * 60_000);
/** One row per state the roster draws: working, waiting on you, finished unread, read, failed. */
const ROW_STATES: SessionRow[] = (
  [
    ["Open the Chadds model", "running", false, "codex", 0],
    ["Approve the duct resize", "waiting", false, "claude", 3],
    ["Size the level 2 duct runs", "completed", true, "codex", 12],
    ["Check the fan schedule", "completed", false, "claude", 95],
    ["Price the fittings", "failed", false, "codex", 60 * 26],
  ] as const
)
  // Unread is the Register's fact, not the row's; the specimen hands it in as Threads does.
  .map(([title, phase, , engine, minutes]) => {
    const ref = SessionRef.make(title);
    return {
      ref,
      root: ref,
      title,
      kind: "thread",
      phase,
      engine,
      updatedAt: minutesAgo(minutes),
      archived: false,
      pinned: false,
      shelf: "active",
      autoSettle: true,
    };
  });

const UNREAD = new Set(ROW_STATES.filter((_, index) => index === 2).map(({ ref }) => ref));

export function LangChatSpecimens() {
  return (
    <>
      <SpecimenFrame name="Switcher" importPath="@pe/kit/lang/switcher">
        <Switcher
          ariaLabel="Pane views"
          value="threads"
          onChange={() => {}}
          options={[
            { value: "threads", label: "Threads", title: "Choose a thread" },
            { value: "world", label: "World", title: "Inspect the thread context" },
          ]}
        />
      </SpecimenFrame>
      <SpecimenFrame name="Thread list" importPath="@pe/kit/lang/list-view">
        <div className="h-80 w-80">
          <Pane title="Threads" ground="artifact" scroll="clip" flush>
            <SessionList rows={ROW_STATES} unread={UNREAD} onPick={() => {}} />
          </Pane>
        </div>
      </SpecimenFrame>
      <SpecimenFrame name="Thumb" importPath="@pe/kit/lang/thumb">
        <div className="flex h-6 gap-1">
          <Thumb label="Pea captured: Level 2 plan" glyph={<FileText aria-hidden />} />
          <Thumb label="You added: schedule.pdf" mine glyph={<FileText aria-hidden />} />
        </div>
      </SpecimenFrame>
      <SpecimenFrame name="Conversation" importPath="#/components/lang/conversation">
        <div className="max-w-2xl space-y-6">
          <ConversationBody role="user">
            <MessageHead role="user" turn={1} at={new Date(2026, 9, 11, 14, 31)} />
            <div className="ml-auto w-fit">
              <MessageBubble>Inspect the mechanical view before we change it.</MessageBubble>
            </div>
          </ConversationBody>
          <ConversationBody role="assistant">
            <MessageHead role="assistant" at={new Date(2026, 9, 11, 14, 31)} />
            <p>
              The view contains 47 visible elements. The schedule change is ready for your review.
            </p>
            <div className="mt-3 flex gap-3">
              <span className="t-small">Capture a view · Operations Demo.rvt · r14</span>
              <ToolStatus state="done" />
            </div>
          </ConversationBody>
          <div className="flex gap-4">
            {(["working", "failed", "cancelled"] as const).map((state) => (
              <ToolStatus key={state} state={state} />
            ))}
          </div>
          <ComposerFrame>
            <Composer
              aria-label="Specimen message"
              placeholder="Ask Pea; @ to point at a thing"
              tools={<span>Ready</span>}
              actions={<Button kind="framed" icon={GitFork} label="Fork this thread" />}
              attach={<Button kind="framed" icon={Paperclip} label="Attach files" />}
              send={<Button kind="commit" icon={ArrowUp} label="send" />}
              onSend={() => undefined}
            />
          </ComposerFrame>
        </div>
      </SpecimenFrame>
    </>
  );
}
