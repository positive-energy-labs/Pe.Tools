import { EmptyState } from "@pe/kit/lang/empty";
import type { Item, SessionView } from "@pe/agent-contracts/pea-session";
import { deepEqual } from "@tanstack/react-router";
import { EndpointError } from "./endpoint-error";
import {
  Component,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  DIAGRAM_TOOL_ID,
  diagramSpecSchema,
  toMermaid,
  toolTitle,
  type DiagramSpec,
} from "@pe/agent-contracts";
import {
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  LoaderCircle,
  MessageSquarePlus,
  Wrench,
} from "lucide-react";
import { useCurrentThreadView } from "./thread-view";
import {
  readRecord,
  skillInvocation,
  toolDetail,
  toolOutputForDisplay,
  type ChatMessage,
  type ChatPart,
  type ToolCall,
  formatBytes,
} from "@pe/agent-contracts/chat-state";
import { actionCall, proposedRecord } from "./chat-plugins";
import { ActionLine, ProposedLine } from "./record-lines";
import { Button } from "@pe/kit/lang/button";
import { annotation } from "#/components/anatomy";
import { PressContent } from "@pe/kit/anatomy/press-content";
import { FactChip, FileChip, MentionChip } from "@pe/kit/lang/chip";
import { mentionWord } from "#/workbench/mention-kind";
import { isPdf, openPdf } from "./open-pdf";
import { Thumbnail } from "./thumbnail";
import { useCopy } from "@pe/kit/lib/use-copy";
import { startFeedback } from "#/components/feedback-picker";
import { reportFault } from "#/host/diagnostics";
import {
  transcriptSegments,
  type CallPart,
  type RunPart,
  type Segment,
} from "./conversation-sequences";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { NativeReadingReferences } from "#/revit/reading-references";
import {
  ConversationBody,
  MessageBubble,
  MessageHead,
  ToolStatus,
} from "#/components/lang/conversation";
import { Code, stringify } from "@pe/kit/lang/code";
import { Markdown } from "./prose";
import { useTurnSubjects, type TurnSubjects } from "./turn-names";

type RegisterMoment = (id: string, el: HTMLElement | null) => void;

/** What a call shows without being opened: its captures, its drawing, its suggestion or action
 *  record. Folding hides machinery, never these. */
function callRecords(call: ToolCall) {
  const result = call.status === "failed" ? (call.result ?? call.error) : call.result;
  const proposed = proposedRecord(call.title, call.args, result);
  return {
    result,
    proposed,
    action: proposed ? null : actionCall(call.title, call.args, result),
    diagram: succeededDiagram(call),
  };
}

/** Everything one section draws that its own message does not hold: the head it wears. */
interface MomentProps {
  message: ChatMessage;
  segments: Segment[];
  continues: boolean;
  turn: number;
  harness: string;
  register: RegisterMoment;
  /** The turn's linked element ids; they freeze once read, so their count keys the memo. */
  subjects?: TurnSubjects;
}

/** The transcript: one memoized section per message, drawn from the same array the lens measures.
 *  Stable ids retain sections; exact content comparison skips unchanged refolded entries. */
export const Moments = memo(function Moments({
  messages,
  register,
  harness,
  thread,
}: {
  messages: ChatMessage[];
  register: RegisterMoment;
  /** The thread the turns belong to; without it, element ids stay plain text. */
  thread?: string;
  /** The thread's harness: one thread is one ACP session on one harness, so it answered every Pea turn. */
  harness: string;
}) {
  const groups = transcriptSegments(messages);
  const subjectsOf = useTurnSubjects(thread, messages);
  let turn = 0;
  return messages.flatMap((message, index) => {
    if (message.role === "user") turn += 1;
    const segments = message.role === "system" ? [] : groups.get(message.id)!;
    // Calls continued from the previous message already belong to that sequence's section.
    if (message.role === "assistant" && segments.length === 0) return [];
    // A moment directly under one of the same role draws no role line: a run of pea turns reads
    // as one block, not N banners.
    const continues = messages[index - 1]?.role === message.role;
    const shownTurn = Math.max(1, turn);
    const subjects = message.role === "assistant" ? subjectsOf(message.turnId) : undefined;
    return [
      <Moment
        key={message.id}
        message={message}
        segments={segments}
        continues={continues}
        turn={shownTurn}
        harness={harness}
        register={register}
        subjects={subjects}
      />,
    ];
  });
});

const Moment = memo(
  function Moment({
    message,
    segments,
    continues,
    turn,
    harness,
    register,
    subjects,
  }: MomentProps) {
    const head = useMemo(
      () =>
        message.role === "system" || continues ? null : (
          <MessageHead
            role={message.role}
            harness={harness}
            turn={message.role === "user" ? turn : undefined}
            target={message.target}
          />
        ),
      [message.role, message.target, continues, harness, turn],
    );
    // A host line (the harness session restarted): one quiet sentence, no head, no copy.
    if (message.role === "system")
      return (
        <MomentSection message={message} register={register}>
          {message.failure ? (
            <EndpointError message={message.failure.message} failure={message.failure} />
          ) : (
            <p className="t-small text-ink-2">
              {message.parts.map((part) => (part.type === "text" ? part.text : "")).join(" ")}
            </p>
          )}
        </MomentSection>
      );
    return (
      <MomentSection message={message} register={register}>
        {message.role === "user" ? (
          <UserMoment message={message} head={head} />
        ) : (
          <AssistantMoment message={message} head={head} segments={segments} subjects={subjects} />
        )}
      </MomentSection>
    );
  },
  (prev, next) => {
    const { createdAt: beforeAt, ...before } = prev.message;
    const { createdAt: afterAt, ...after } = next.message;
    return (
      beforeAt?.getTime() === afterAt?.getTime() &&
      before.id === after.id &&
      prev.register === next.register &&
      prev.subjects === next.subjects &&
      prev.continues === next.continues &&
      prev.turn === next.turn &&
      prev.harness === next.harness &&
      deepEqual(before, after) &&
      deepEqual(prev.segments, next.segments)
    );
  },
);

function MomentSection({
  message,
  register,
  children,
}: {
  message: ChatMessage;
  register: RegisterMoment;
  children: ReactNode;
}) {
  const { id, role } = message;
  const setRef = useCallback((el: HTMLElement | null) => register(id, el), [register, id]);
  const markdown = message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n");
  return (
    <section
      aria-label={`${role === "user" ? "User" : role === "system" ? "Host" : "Assistant"} message`}
      data-key={id}
      data-role={role}
      {...annotation("moment")}
      ref={setRef}
      className="group/moment relative"
    >
      {children}
      {role !== "system" &&
      message.parts.some((part) => part.type !== "tool-call" && part.type !== "reasoning") ? (
        <div className="dl-message-controls" data-role={role}>
          {message.createdAt ? (
            <time className="dl-message-meta" dateTime={message.createdAt.toISOString()}>
              {message.createdAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
            </time>
          ) : null}
          {markdown ? <CopyMessage markdown={markdown} /> : null}
          <MessageFeedback />
        </div>
      ) : null}
    </section>
  );
}

const MessageFeedback = memo(function MessageFeedback() {
  return (
    <Button
      label="Feedback about this message"
      reason="Send feedback about this message"
      icon={<MessageSquarePlus size={13} />}
      onClick={(event) => startFeedback(event.currentTarget.closest("section") ?? undefined)}
    />
  );
});

function CopyMessage({ markdown }: { markdown: string }) {
  const { copied, copy } = useCopy();
  const current = useRef({ markdown, copy });
  current.current = { markdown, copy };
  return useMemo(
    () => (
      <Button
        label={copied ? "Message copied" : "Copy message"}
        reason="Copy this message as markdown"
        icon={copied ? <Check size={13} /> : <Copy size={13} />}
        onClick={() => current.current.copy(current.current.markdown)}
      />
    ),
    [copied],
  );
}

function UserMoment({ message, head }: { message: ChatMessage; head: ReactNode }) {
  const text = message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .trim();
  const attachments = message.parts.flatMap((part) =>
    part.type === "image" || part.type === "file" ? [part] : [],
  );
  const skill = skillInvocation(text);
  return (
    <ConversationBody role="user">
      {head}
      <div className="ml-auto flex w-fit max-w-[76%] flex-col items-end gap-1.5">
        {attachments.length > 0 || message.mentions ? (
          <div className="flex flex-wrap items-end justify-end gap-1.5">
            {/* What Pea received with the turn; the `@Title` tokens in the text stay plain. */}
            {message.mentions?.map((mention) => (
              <MentionChip
                key={mention.key}
                label={mention.title}
                kind={mentionWord(mention.kind)}
                pointer={mention.key}
                facts={mention.facts}
                takenAt={mention.takenAt}
              />
            ))}
            {attachments.map((part, index) => (
              <Attachment key={index} part={part} />
            ))}
          </div>
        ) : null}

        {text ? (
          <MessageBubble>
            {skill ? (
              <span className="inline-flex flex-wrap items-baseline gap-1.5">
                <FactChip title={`Ran the ${skill.name} skill`}>/{skill.name}</FactChip>
                {skill.args ? <span>{skill.args}</span> : null}
              </span>
            ) : (
              text
            )}
          </MessageBubble>
        ) : null}
      </div>
    </ConversationBody>
  );
}

function AssistantMoment({
  message,
  head,
  segments,
  subjects,
}: {
  message: ChatMessage;
  head: ReactNode;
  segments: Segment[];
  subjects?: TurnSubjects;
}) {
  const { running } = message;
  return (
    <ConversationBody role="assistant">
      {head}
      {/* `data-blocks`: the lens measures this column's children as the turn's rendered blocks (a
          collapsed tool run is one), so the rail's notches draw what the transcript draws. */}
      <div className="flex min-w-0 flex-col gap-2" data-blocks="">
        <PartsBoundary>
          {segments.map((segment) =>
            "run" in segment ? (
              <ToolGroup key={segment.key} run={segment.run} />
            ) : (
              <Part key={segment.index} part={segment.part} subjects={subjects} />
            ),
          )}
        </PartsBoundary>
        {running && segments.some((segment) => "part" in segment) ? (
          <span {...annotation("streaming-caret")} aria-hidden="true" />
        ) : null}
      </div>
    </ConversationBody>
  );
}

/** The run in order: a call is a marker, a thought a quiet disclosure. */
function RunStack({ run }: { run: RunPart[] }) {
  return (
    <div className="flex min-w-0 flex-col">
      {run.map((part, index) =>
        part.type === "reasoning" ? (
          <ReasoningPart key={index} text={part.text} />
        ) : (
          <ToolCallPart key={part.call.id} call={part.call} recordsOnly={false} />
        ),
      )}
    </div>
  );
}

/** What folding never hides: the calls' records, then the group's images. Draws nothing when
 *  no call has either. */
function RecordsStack({ parts }: { parts: CallPart[] }) {
  const shown = parts.filter((part) => {
    const { proposed, action, diagram } = callRecords(part.call);
    return proposed || action || diagram;
  });
  // The images sit at the group's foot, below every later call's records, visible without opening
  // a call and while one still runs.
  const images = parts.flatMap(({ call }) =>
    call.images.map((src, index) => ({
      src,
      name: call.target
        ? (call.target.split(/[\\/]/).at(-1) ?? call.target)
        : `${toolTitle(call.title)} image ${index + 1}`,
    })),
  );
  if (shown.length === 0 && images.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col" data-tool-records="">
      {shown.map((part) => (
        <ToolCallPart key={part.call.id} call={part.call} recordsOnly />
      ))}
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" data-tool-images="">
          {images.map((image, index) => (
            <Thumbnail key={index} src={image.src} name={image.name} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Fold machinery (calls and the thoughts between them), never the records it produced. An opened
 * call opens its containing run. A run with no call yet is just its thoughts.
 */
const ToolGroup = memo(
  function ToolGroup({ run }: { run: RunPart[] }) {
    const view = useCurrentThreadView();
    const openKey = useAtomValue(view.atoms.openCallKey);
    const parts = run.filter((part): part is CallPart => part.type === "tool-call");
    const holdsOpenCall = parts.some((part) => openKey === `tool:${part.call.id}`);
    const [open, setOpen] = useState(false);
    useEffect(() => {
      if (holdsOpenCall) setOpen(true);
    }, [holdsOpenCall]);
    const tools = parts.map((part) => part.call);
    if (parts.length === 0) return <RunStack run={run} />;
    return (
      <div className="flex min-w-0 flex-col gap-1">
        <ToolRunFold
          calls={tools}
          thoughts={run.length - parts.length}
          open={open}
          onToggle={setOpen}
        >
          <RunStack run={run} />
        </ToolRunFold>
        <RecordsStack parts={parts} />
      </div>
    );
  },
  (prev, next) => deepEqual(prev.run, next.run),
);

/** Latest activity stays readable while the sequence grows; a failure is counted and named once. */
function ToolRunFold({
  calls,
  thoughts,
  open,
  onToggle,
  children,
}: {
  calls: ToolCall[];
  thoughts: number;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: ReactNode;
}) {
  const failures = calls.filter((call) => call.status === "failed");
  const failed = failures.length;
  const working = calls.some((call) => call.status === "in_progress");
  const latest = calls.at(-1)!;
  const latestId = useRef(latest.id);
  const [newCall, setNewCall] = useState(false);
  useEffect(() => {
    if (latestId.current === latest.id) return;
    latestId.current = latest.id;
    setNewCall(true);
    const timer = setTimeout(() => setNewCall(false), 1400);
    return () => clearTimeout(timer);
  }, [latest.id]);
  // One outcome, one voice: only the glyph is toned; the count says how many failed, and the label
  // names the first failed call once the run settles (the latest while it works).
  const Glyph = working ? LoaderCircle : failed ? CircleAlert : Wrench;
  const named = (!working && failures[0]) || latest;
  const summary = toolDetail(named)?.text ?? toolTitle(named.title);
  return (
    <details
      {...annotation("tool-run")}
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open !== open) onToggle(event.currentTarget.open);
      }}
    >
      <summary className="dl-tool-run-summary" data-new-call={newCall ? "" : undefined}>
        <Glyph
          size={13}
          data-tone={failed ? "caution" : undefined}
          aria-hidden="true"
          className={working ? "animate-spin" : undefined}
        />
        <span className="face-mono">
          {calls.length} {calls.length === 1 ? "tool" : "tools"}
          {thoughts > 0 ? ` · ${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}` : ""}
          {failed > 0 ? ` · ${failed} failed` : ""}
        </span>
        <TooltipHint content={summary}>
          <span className="dl-tool-run-latest">{summary}</span>
        </TooltipHint>
        {working ? <span className="sr-only">Running</span> : null}
      </summary>
      {children}
    </details>
  );
}

const Part = memo(
  function Part({
    part,
    subjects,
  }: {
    part: Exclude<ChatPart, CallPart>;
    subjects?: TurnSubjects;
  }): ReactNode {
    switch (part.type) {
      case "text":
        // Bare element ids link only through the turn's frozen, host-pinned names (turn-names.tsx).
        return <Markdown text={part.text} subjects={subjects} />;
      case "image":
      case "file":
        return <Attachment part={part} />;
    }
  },
  (prev, next) => prev.subjects === next.subjects && deepEqual(prev.part, next.part),
);

type AttachmentPart = Extract<ChatPart, { type: "image" | "file" }>;

/** A sent file: an image is a thumbnail that opens full size; a file is a name and size chip, a PDF's name opens it. */
function Attachment({ part }: { part: AttachmentPart }) {
  if (part.type === "file") {
    const { name, mimeType, data, size } = part;
    return (
      <FileChip
        name={name}
        meta={formatBytes(size)}
        title={`${name} (${mimeType}), sent with this message`}
        open={isPdf(mimeType, data) ? () => openPdf(data) : undefined}
      />
    );
  }
  return <Thumbnail src={part.image} name={part.name ?? "attachment"} />;
}

class PartsBoundary extends Component<{ children: ReactNode }, { error?: string }> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  componentDidCatch(error: unknown) {
    reportFault({ code: "parts.failed" }, error);
  }
  render(): ReactNode {
    if (this.state.error)
      return (
        <div className="t-prose" data-tone="caution">
          {this.state.error}
        </div>
      );
    return this.props.children;
  }
}

function ReasoningPart({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="hairline-l-faint pl-2">
      <Button
        kind="quiet"
        label="Thought process"
        reason="Pea's chain of thought for this turn — collapsed so the spine stays calm"
        onClick={() => setOpen((value) => !value)}
      >
        <PressContent geometry="baseline">
          <ChevronRight size={12} className={`transition-transform ${open ? "rotate-90" : ""}`} />
          <span>Thought process</span>
        </PressContent>
      </Button>
      {open ? (
        <div className="mt-1 mb-0.5 px-2 t-prose text-ink-2 whitespace-pre-wrap">{text}</div>
      ) : null}
    </div>
  );
}

/** The spec a succeeded `diagram` call drew, or undefined for any other call. */
function succeededDiagram(call: ToolCall): DiagramSpec | undefined {
  if (call.title !== DIAGRAM_TOOL_ID || call.status !== "completed") return undefined;
  if (readRecord(call.result)?.ok !== true) return undefined;
  const spec = diagramSpecSchema.safeParse(call.args);
  return spec.success ? spec.data : undefined;
}

const OPEN_TIP = "open this call's input and output";
const CLOSE_TIP = "close this call";

const ToolCallPart = memo(
  function ToolCallPart({ call, recordsOnly }: { call: ToolCall; recordsOnly: boolean }) {
    const view = useCurrentThreadView();
    const openKey = useAtomValue(view.atoms.openCallKey);
    // One call is open at a time: clicking a marker opens its I/O in place, and opening another
    // closes it.
    const key = `tool:${call.id}`;
    const open = openKey === key;
    const running = call.status === "in_progress";
    const failed = call.status === "failed";
    // The runtime's cancel record rides the same record path: a word, no tag, nothing to press.
    const cancelled = call.status === "cancelled";
    const record = cancelled ? " — cancelled" : null;
    // TODO: Manual D drive-7 verdict E (S9): "The Pea transcript shows its tool rows' paths" to raw-id tool-result files. Present inspectable names here.
    const title = toolTitle(call.title);
    const detail = toolDetail(call);
    const tone = failed ? "failed" : running ? "active" : "";
    const { result, proposed, action, diagram } = callRecords(call);
    // What the run actually touched: the Scope revision it was admitted under and the session and
    // document the host resolved to. Read from the result, so it is evidence, not intent.
    const ran = readRecord(result);
    const ranTarget = readRecord(ran?.target);
    const revision = typeof ran?.revision === "number" ? ran.revision : undefined;
    return (
      // An opened call is one object: its row is the head and its I/O the body, inside one artifact edge.
      <div
        className="flex min-w-0 flex-col gap-0.5"
        data-tool-id={recordsOnly ? undefined : call.id}
        data-surface={!recordsOnly && open ? "artifact" : undefined}
      >
        {!recordsOnly ? (
          <TooltipHint content={`${call.title} · ${open ? CLOSE_TIP : OPEN_TIP}`}>
            <div
              {...annotation("tool-marker")}
              data-kind="tool"
              data-open={open ? "" : undefined}
              role="button"
              tabIndex={0}
              onClick={() => view.actions.setOpenCallKey(open ? null : key)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  view.actions.setOpenCallKey(open ? null : key);
                }
              }}
              className={tone}
            >
              <span>⌗ {title}</span>
              {detail?.emitted ? (
                <code>{detail.text}</code>
              ) : detail ? (
                <span>{detail.text}</span>
              ) : null}
              {record ? <span>{record}</span> : null}
              {revision !== undefined ? (
                <span className="face-mono" data-testid="tool-revision">
                  r{revision}
                </span>
              ) : null}
              {ranTarget && (ranTarget.session || ranTarget.document) ? (
                <span data-testid="tool-target">
                  {[ranTarget.session, ranTarget.document].filter(Boolean).join(" · ")}
                </span>
              ) : null}

              {record ? null : (
                <ToolStatus state={failed ? "failed" : running ? "working" : "done"} />
              )}
            </div>
          </TooltipHint>
        ) : null}
        {/* A diagram call draws its own args once the host accepted them (agent ledger). */}
        {recordsOnly && diagram ? (
          <Code code={toMermaid(diagram)} lang="mermaid" title={diagram.title ?? "diagram"} />
        ) : null}
        {!recordsOnly && open ? (
          <div {...annotation("tool-body")}>
            {call.status === "completed" ? <NativeReadingReferences result={result} /> : null}
            <Code code={stringify(call.args)} lang="json" title="in" copyLabel="Copy input" />
            {result === undefined ? null : failed ? (
              <Code
                code={stringify(toolOutputForDisplay(result))}
                lang="json"
                title="out"
                copyLabel="Copy output"
                tone="caution"
                wrap
              />
            ) : (
              <Code
                code={stringify(toolOutputForDisplay(result))}
                lang="json"
                title="out"
                copyLabel="Copy output"
              />
            )}
          </div>
        ) : null}
        {recordsOnly && proposed ? <ProposedLine record={proposed} /> : null}
        {recordsOnly && action ? <ActionLine call={action} told={failed} /> : null}
      </div>
    );
  },
  (prev, next) => deepEqual(prev, next),
);

export function SessionMoments({ session }: { session?: SessionView }) {
  if (!session?.items.length)
    return (
      <EmptyState story="scope" exit="ask below or choose a thread">
        No messages yet
      </EmptyState>
    );

  return session.items.map((item, index, items) => (
    <SessionMoment
      key={item.ref}
      item={item}
      provider={session.model.provider}
      continued={items[index - 1]?.kind === item.kind}
    />
  ));
}

function SessionMoment({
  item,
  provider,
  continued,
}: {
  item: Item;
  provider: string;
  continued: boolean;
}) {
  switch (item.kind) {
    case "user":
    case "assistant": {
      const role = item.kind;
      return (
        <ConversationBody role={role}>
          {continued ? null : <MessageHead role={role} harness={provider} />}
          {role === "user" ? (
            <MessageBubble>
              {item.text ? <Markdown text={item.text} /> : null}
              {item.attachments.length ? (
                <span>
                  {item.attachments.length}{" "}
                  {item.attachments.length === 1 ? "attachment" : "attachments"}
                </span>
              ) : null}
            </MessageBubble>
          ) : (
            <Markdown text={item.text} />
          )}
        </ConversationBody>
      );
    }
    case "reasoning":
      return (
        <details>
          <summary>Reasoning</summary>
          <Markdown text={item.text} />
        </details>
      );
    case "plan":
      return (
        <ul aria-label="Plan">
          {item.steps.map((step, index) => (
            <li key={index}>
              {step.done ? "✓ " : "○ "}
              {step.text}
            </li>
          ))}
        </ul>
      );
    case "notice":
      return <p role="status">{item.text}</p>;
    case "tool":
      return (
        <details>
          <summary>
            {item.title} <ToolStatus state={item.phase === "running" ? "working" : item.phase} />
          </summary>
          {item.input === undefined ? null : (
            <Code code={stringify(item.input)} lang="json" title="in" />
          )}
          {item.output === undefined ? null : (
            <Code code={stringify(item.output)} lang="json" title="out" />
          )}
        </details>
      );
  }
}
