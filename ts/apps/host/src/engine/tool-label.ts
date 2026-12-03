import { PE_TOOL_SERVER } from "@pe/agent-contracts/pea-session";
import { peaToolLabels } from "@pe/mcps";

/** The engine item kinds that are tool calls. */
export const toolItemTypes: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "mcp_tool_call",
  "file_change",
  "web_search",
  "file_search",
  "subagent",
]);

/** The engine's own MCP servers: their tools are the engine's, read from `ENGINE_TOOL_LABELS`. */
const ENGINE_SERVERS = new Set([
  "t3-code",
  "t3_code",
  "t3code",
  "t3-code-direct",
  "t3_code_direct",
]);
export const isEngineToolServer = (server: string | null | undefined) =>
  server != null && ENGINE_SERVERS.has(server);
/** A name that is not cleanly one server and one tool: never Pe's, always the generic label. */
export const OTHER_SERVER = "other";

/**
 * A call's identity: the server that offered it and the tool's own name. The engine's structured
 * `toolSource` (`{ key: "mcp:<server>" }`) wins; otherwise this is the one parse of the flattened
 * name: Claude `mcp__server__tool`, Codex `server.tool`, a bare word for the engine's own tools.
 * Anything else is `OTHER_SERVER`, so it can never pass for Pe's.
 */
export function toolIdentity(
  wire: string,
  source?: { readonly key: string } | null,
): { server: string | null; name: string } {
  const word = /^[A-Za-z0-9_-]+$/;
  const claude = serverAndName(
    /^mcp__([A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*?)__([A-Za-z0-9_-]+)$/,
    wire,
  );
  const codex = serverAndName(/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/, wire);
  const other = { server: OTHER_SERVER, name: wire };
  const sourced = source?.key.startsWith("mcp:") ? source.key.slice("mcp:".length) : null;
  // A structured source that names no clean server is unknown; it never falls back to the name.
  if (sourced !== null && !word.test(sourced)) return other;
  if (sourced) {
    const name = [claude, codex].find((parsed) => parsed?.server === sourced)?.name ?? wire;
    return word.test(name) ? { server: sourced, name } : other;
  }
  return claude ?? codex ?? (word.test(wire) ? { server: null, name: wire } : other);
}
const serverAndName = (pattern: RegExp, wire: string) => {
  const [, server, name] = pattern.exec(wire) ?? [];
  return server && name ? { server, name } : null;
};

/** Engine tools a person meets in a Pe chat, both engines' spellings folded together (lowercase,
 *  no spaces, `_` or `-`): Codex's item kinds and engine tools, Claude Code's built-ins. */
const ENGINE_TOOL_LABELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    commandexecution: "Run a command",
    bash: "Run a command",
    monitor: "Watch a command",
    filechange: "Change files",
    edit: "Edit a file",
    multiedit: "Edit a file",
    write: "Write a file",
    notebookedit: "Edit a notebook",
    read: "Read a file",
    glob: "Find files",
    grep: "Search files",
    ls: "List files",
    filesearch: "Search files",
    websearch: "Search the web",
    webfetch: "Read a web page",
    task: "Hand off to a helper",
    agent: "Hand off to a helper",
    subagent: "Hand off to a helper",
    delegatetask: "Hand off a task",
    taskcreate: "Update the task list",
    taskupdate: "Update the task list",
    tasklist: "Check the task list",
    taskget: "Check the task list",
    todowrite: "Update the task list",
    taskoutput: "Check on a helper",
    taskstop: "Stop a helper",
    toolsearch: "Load tools",
    skill: "Use a skill",
    orchestratorcapabilities: "Check available helpers",
    t3threadread: "Read a chat",
    t3threadlist: "List chats",
    t3threadsend: "Message a chat",
    t3threadlaunch: "Start a chat",
    t3threadwait: "Wait for a chat",
    t3backgroundwait: "Wait for a task",
    htmlpreview: "Preview a page",
    htmlrender: "Show a picture",
    t3previewlist: "List browser tabs",
    previewopen: "Open a browser tab",
    previewstatus: "Check the browser",
    previewsnapshot: "Look at the browser",
    previewact: "Use the browser",
    previewnavigate: "Open a page in the browser",
  }),
);
/** Other servers whose name a coworker would recognize, as they would say it. */
const PLAIN_SERVERS: ReadonlyMap<string, string> = new Map(
  Object.entries({ github: "GitHub", excalidraw: "Excalidraw", playwright: "the browser" }),
);
const LABEL_MAX = 60;
const CAPTION_MAX = 120;
/** Cut at a length, with an ellipsis: every label and caption is bounded where it is made. */
export const bounded = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/**
 * What a person reads for a tool call, display only: Pe's own tools from `peaToolLabels` (the list
 * Pe registers its tools from), the engine's from `ENGINE_TOOL_LABELS`, and anything else "Used a
 * tool", naming its server only when that is a known, plain name. A raw identifier is never
 * transformed into a label; it stays in the call's details.
 */
export function toolLabel({ server, name }: { server: string | null; name: string }) {
  const pe = server === PE_TOOL_SERVER && PE_TOOL_LABELS.get(name);
  const engine =
    (server === null || isEngineToolServer(server)) && ENGINE_TOOL_LABELS.get(fold(name));
  const plain = server && PLAIN_SERVERS.get(server);
  return bounded(pe || engine || (plain ? `Used a tool from ${plain}` : "Used a tool"), LABEL_MAX);
}
const PE_TOOL_LABELS: ReadonlyMap<string, string> = new Map(Object.entries(peaToolLabels));
const fold = (name: string) => name.toLowerCase().replaceAll(/[\s_-]/g, "");

/**
 * The engine's caption, bounded, without a leading raw tool name and its separator ("WebFetch: …",
 * "acme.sync_sheet_index — starting"). A caption that still carries a raw identifier elsewhere is
 * not plain words and is dropped; the label stands alone.
 */
export function toolCaption(title: string | null | undefined, wire: string, name: string) {
  const bare = [wire, name].reduce((rest, raw) => {
    const after = rest.slice(raw.length);
    return rest.toLowerCase().startsWith(raw.toLowerCase()) && /^(?:[\s:–—-]|$)/.test(after)
      ? after.replace(/^[\s:–—-]+/, "")
      : rest;
  }, (title ?? "").trim());
  const raw = [wire, name].filter((id) => /[._]/.test(id));
  if (
    !bare ||
    fold(bare) === fold(name) ||
    raw.some((id) => bare.toLowerCase().includes(id.toLowerCase()))
  )
    return "";
  return bounded(bare, CAPTION_MAX);
}

/** A tool item's identity and the words a person reads for it. */
export function toolFields(item: {
  readonly type: string;
  readonly toolName?: string | null;
  readonly toolSource?: { readonly key: string } | null;
  readonly title?: string | null;
}) {
  const wire = item.toolName ?? item.type;
  const identity = toolIdentity(wire, item.toolSource);
  return {
    ...(identity.server ? { server: identity.server } : {}),
    name: identity.name,
    label: toolLabel(identity),
    title: toolCaption(item.title, wire, identity.name),
  };
}
