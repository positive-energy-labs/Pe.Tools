import { chatSeedChoices } from "./chat-example-choices";
import { DateTime } from "effect";
import {
  AssetRef,
  CallRef,
  ItemRef,
  LaneId,
  PE_TOOL_SERVER,
  SessionRef,
  type Item,
  type SessionView,
} from "@pe/agent-contracts/pea-session";
import {
  address,
  documentKeySchema,
  contributionSourcePath,
  documentRows,
  defaultCapabilityIcon,
  parseContributionKey,
  mentionOf,
  mentionToken,
  type Capability,
  type CapabilityCatalog,
  type ThreadWorkSnapshot,
} from "@pe/agent-contracts";
import { CHECKOUT_HOT, MACHINE_SEEDS } from "../machine/open-examples.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 7, 30, 19, minute));
const ref = SessionRef.make("demo-review");
const run = { thread: ref, turn: "review-1" };
const user = (text: string, attachments: string[] = []): Extract<Item, { kind: "user" }> => ({
  kind: "user",
  ref: ItemRef.make("ask"),
  run,
  text,
  attachments: attachments.map((asset) => AssetRef.make(asset)),
  context: {},
});
const assistant = (text: string): Item => ({
  kind: "assistant",
  ref: ItemRef.make("answer"),
  run,
  text,
  streaming: false,
});
// What the host's tool projection hands the web for a call on Pe's own server.
const TOOL_LABELS = new Map([
  ["pe_read", "Read"],
  ["pe_do", "Do"],
  ["diagram", "Draw a diagram"],
]);
const tool = (
  id: string,
  name: string,
  input: unknown,
  output?: Extract<Item, { kind: "tool" }>["output"],
  phase: "running" | "done" | "failed" = "done",
): Item => ({
  kind: "tool",
  ref: ItemRef.make(id),
  call: CallRef.make(id),
  run,
  server: PE_TOOL_SERVER,
  name,
  label: TOOL_LABELS.get(name) ?? name,
  title: "",
  phase,
  input,
  output,
});
const view = (items: Item[], running = false): SessionView => ({
  ref,
  title: "Level 2 coordination review",
  environment: "fixture-env",
  model: {
    lane: {
      kind: "live",
      id: LaneId.make("example-claude"),
      engine: "claude",
      pays: "subscription",
      via: { kind: "direct" },
    },
    model: "claude-sonnet",
  },
  lineage: { root: ref },
  runs: [
    {
      ref: run,
      ordinal: 1,
      phase: running ? "running" : "completed",
      startedAt: DateTime.makeUnsafe(at(30)),
    },
  ],
  delivery: running ? { busy: true, run } : { busy: false },
  children: [],
  background: [],
  queued: [],
  items,
});
const REVIEW = {
  ...view(
    [
      user("Inspect the active Level 2 mechanical view before we touch it."),
      tool(
        "visible-summary",
        "pe_read",
        { key: "op:revit.context.visible-summary" },
        { ok: true, visibleElements: 47 },
      ),
      {
        kind: "plan",
        ref: ItemRef.make("plan"),
        run,
        steps: [
          { text: "Inspect the active mechanical view", done: true },
          { text: "Review the schedule change", done: false },
        ],
      },
      assistant(
        "I found 47 visible elements across Mechanical Equipment, Pipe Fittings and Plumbing Fixtures.",
      ),
      tool("apply", "pe_do", { key: "op:schedules.apply" }, undefined, "running"),
    ],
    true,
  ),
  usage: { used: 9400, window: 200000 },
};
/** A duct system as pea passes it to the `diagram` tool: AHU, two mains, four branches, VAVs. */
const DUCT_DIAGRAM_ARGS = {
  title: "AHU-1 supply air",
  direction: "LR",
  nodes: [
    { id: "AHU1", label: "AHU-1\n8000 cfm", shape: "stadium" },
    { id: "M1", label: "Main A" },
    { id: "M2", label: "Main B" },
    { id: "B1", label: "Branch A1" },
    { id: "B2", label: "Branch A2" },
    { id: "B3", label: "Branch B1" },
    { id: "B4", label: "Branch B2" },
    { id: "V1", label: "VAV A1-1", shape: "round" },
    { id: "V2", label: "VAV A2-1", shape: "round" },
    { id: "V3", label: "VAV B1-1", shape: "round" },
    { id: "V4", label: "VAV B2-1", shape: "round" },
  ],
  edges: [
    { from: "AHU1", to: "M1", label: "4800 cfm", style: "thick" },
    { from: "AHU1", to: "M2", label: "3200 cfm", style: "thick" },
    { from: "M1", to: "B1", label: "2400 cfm" },
    { from: "M1", to: "B2", label: "2400 cfm" },
    { from: "M2", to: "B3", label: "1600 cfm" },
    { from: "M2", to: "B4", label: "1600 cfm", style: "dashed" },
    { from: "B1", to: "V1", label: "2400 cfm" },
    { from: "B2", to: "V2", label: "2400 cfm" },
    { from: "B3", to: "V3", label: "1600 cfm" },
    { from: "B4", to: "V4", label: "1600 cfm" },
  ],
  groups: [
    { id: "mainA", label: "Main A", nodes: ["M1", "B1", "B2", "V1", "V2"] },
    { id: "mainB", label: "Main B", nodes: ["M2", "B3", "B4", "V3", "V4"] },
  ],
};

/** The tool refused the spec: its output is the validation error. */
const DIAGRAM_REJECTED = {
  error: true,
  message:
    'Tool input validation failed for diagram. Please fix the following errors and try again:\n- nodes.1.id: duplicate id "AHU"\n- edges.3.to: no node "VAV-9"',
};

const DIAGRAM = view([
  user("Sketch the AHU-1 supply duct system with airflow on each run."),
  tool("diagram-bad", "diagram", {}, DIAGRAM_REJECTED, "failed"),
  tool("diagram-ok", "diagram", DUCT_DIAGRAM_ARGS, {
    ok: true,
    nodes: 11,
    edges: 10,
    groups: 2,
  }),
  assistant("AHU-1 splits 60/40 across the two mains. Branch B2 is still planned."),
]);
const ATTACH = view([
  user("Is Branch B2 sized right?", ["riser.png", "duct-sizes.csv", "damper-submittal.pdf"]),
  assistant(
    "Branch B2 carries 1600 cfm at 1300 fpm in 16x12. The submittal lists 0.04 in. w.g. across the damper at that flow.",
  ),
]);
const SKILL = view([
  user("/review-schedule Mechanical Equipment Schedule"),
  tool("schedule", "pe_read", { key: "op:schedules.read" }, { ok: true, rows: 38, blanks: 4 }),
  assistant("Mechanical Equipment Schedule: 38 rows, 4 with a blank Mark."),
]);
export const CHAT_SEED_THREADS = [
  { id: ref, title: REVIEW.title, updatedAt: at(37).toISOString() },
  {
    id: SessionRef.make("demo-followup"),
    title: "Air terminal follow-up",
    updatedAt: at(12).toISOString(),
  },
];
const DEMO_KEY = documentKeySchema.parse("project:file:c:/review/operations demo.rvt");
const DEMO_ADDRESS = address("C:\\Review\\Operations Demo.rvt");

const machineSeed = MACHINE_SEEDS["controlled-hot"];
if (machineSeed.state !== "ready") throw new Error("Chat seed requires a ready Machine fixture");

/** `GET /pe/capabilities` as a hostless page sees it: the seed inventory's session, Revit's recent
 * documents and one row of each kind. No `doc:` or `recent:` rows: the `@` menu derives them. */
const CATALOG = {
  at: at(29).toISOString(),
  machine: {
    ...machineSeed.observation,
    revit: {
      years: [2026],
      unclassifiedAttachments: [],
      sessions: [
        {
          ...CHECKOUT_HOT,
          row: { ...CHECKOUT_HOT.row, year: 2026 },
          attachment: {
            session: "pe.app-26",
            pid: 2501,
            processStartUtcUnixMs: 0,
            documentIdentity: "sdk-open-v1",
            documents: [
              {
                session: "pe.app-26",
                openId: "open-1",
                key: DEMO_KEY,
                fence: { incarnationId: "demo", openId: "open-1", keyEpoch: 0 },
                title: "Operations Demo.rvt",
                address: DEMO_ADDRESS,
                isFamilyDocument: false,
                isActive: true,
                access: { kind: "read" },
              },
            ],
          },
        },
      ],
    },
  },
  recents: [
    recent(
      "Boiler Plant Retrofit",
      "C:\\Projects\\2611 Boiler Plant\\Boiler Plant Retrofit.rvt",
      1,
    ),
    recent(
      "MEP_Belmont_R26",
      "cld://US/{bd39078b-b752-475d-9de5-e542894a9eaa}Belmont%20Studio/{890eeb3d-5633-4964-be48-0aa4f686ed1d}MEP_Belmont_R26.rvt",
      2,
    ),
    recent("PE Duct Tag", "C:\\Standards\\Families\\Annotation\\PE Duct Tag.rfa", 3),
  ],
  sources: {
    ops: { state: "ready" },
    routes: { state: "ready" },
    pods: { state: "ready" },
    skills: { state: "ready" },
  },
  diagnostics: [],
  capabilities: [
    row(
      "skill:@product/skills/review-schedule",
      "skill",
      "review-schedule",
      "Review a schedule for blanks, outliers and drift.",
    ),
    row(
      "skill:@product/skills/build-pod",
      "skill",
      "build-pod",
      "Turn a working script into a Pod the user can press.",
    ),
    row(
      "route:schedules",
      "route-doc",
      "Schedules",
      "Read the Schedules document you co-edit with the user.",
    ),
    row(
      "route:schedules.apply",
      "route-command",
      "Schedules: apply",
      "Apply the reviewed schedule rows to Revit.",
    ),
    row(
      "op:revit.catalog.loaded-families",
      "op",
      "Loaded families",
      "List the families loaded in the open document.",
    ),
    row(
      "op:revit.context.open-views",
      "op",
      "Open views",
      "The views open in the active document, with their ids.",
    ),
    // Ops the live catalog titles by their key: the menu reads their description instead.
    row(
      "op:parameter-links.read",
      "op",
      "parameter-links.read",
      "Read the stored parameter-link profile and runtime status, and optionally evaluate the authored links.",
    ),
    row(
      "op:revit.context.document-session",
      "op",
      "revit.context.document-session",
      "Read the active document and its session.",
    ),
    row(
      "op:parameters.list",
      "op",
      "parameters.list",
      "List the parameters of the open document, with their groups and bindings.",
    ),
    row(
      "script:@sheets/src/Rename.cs",
      "script",
      "Sheets: rename",
      "Rename sheets from a pattern.",
    ),
  ],
} satisfies CapabilityCatalog;

function row(
  key: string,
  kind: Capability["kind"],
  title: string,
  description: string,
): Capability {
  const reference = parseContributionKey(key);
  return {
    key,
    kind,
    icon: defaultCapabilityIcon(kind),
    title,
    description,
    needs: kind === "op" || kind === "script" ? "document" : "nothing",
    effect: kind === "route-command" || kind === "script" ? "command" : "query",
    mutates: kind === "route-command" || kind === "script",
    principal: ["human", "pea", "page", "external-mcp"],
    input: {},
    source: "seed",
    // A packaged row names its admitted entry, as the host's catalog does.
    ...(reference
      ? {
          package: {
            id: reference.packageId,
            path: contributionSourcePath(reference),
            sha256: "0".repeat(64),
          },
        }
      : {}),
    rank: 0,
  };
}

function recent(title: string, path: string, rank: number) {
  const cloud = /^cld:\/\/(\w+)\/\{([^}]+)\}[^/]*\/\{([^}]+)\}/.exec(path);
  return {
    title,
    path,
    isCloud: cloud !== null,
    region: cloud?.[1] ?? null,
    projectGuid: cloud?.[2] ?? null,
    modelGuid: cloud?.[3] ?? null,
    year: 2026,
    savedYear: cloud ? null : 2026,
    rank,
  };
}

const byKey = (key: string) => CATALOG.capabilities.find((found) => found.key === key)!;
const MENTIONED = [
  mentionOf(documentRows(CATALOG)[0]!, CATALOG),
  mentionOf(byKey("skill:@product/skills/review-schedule"), CATALOG),
];

const MENTION = view([
  {
    ...user(
      `Run ${mentionToken(MENTIONED[1]!)} over the schedules in ${mentionToken(MENTIONED[0]!)}.`,
    ),
    context: { mentions: MENTIONED },
  },
  assistant("The Mechanical Equipment Schedule has 38 rows and 4 blank Marks."),
]);

const readings = { machine: CATALOG.machine, capabilities: CATALOG };
const seed = (name: keyof typeof chatSeedChoices, work: SessionView) => ({
  title: chatSeedChoices[name],
  work,
  readings,
});

export const CHAT_SEEDS = {
  send: seed("send", REVIEW),
  new: seed("new", { ...REVIEW, items: [], runs: [], delivery: { busy: false }, usage: undefined }),
  diagram: seed("diagram", DIAGRAM),
  attach: seed("attach", ATTACH),
  skill: seed("skill", SKILL),
  mention: seed("mention", MENTION),
  closed: seed("closed", ATTACH),
  granted: seed("granted", REVIEW),
  stop: seed("stop", REVIEW),
} satisfies Record<keyof typeof chatSeedChoices, ReturnType<typeof seed>>;

/** `?fixture=` Work for `demoThreads`: none, one document with two Works, three documents with one
 *  closed, and a closed document whose Work is unfinished. Demo only; outside it the
 *  `thread-work` Reading is the source. Ids are opaque handles, never shown. */
export const CHAT_SEED_THREAD_WORK = {
  observedAt: at(37).toISOString(),
  threads: [
    { threadId: "fixture-local", documents: [], works: [] },
    {
      threadId: "demo-review",
      documents: [{ id: "doc-ops", name: "Operations Demo.rvt", availability: "open" }],
      works: [
        {
          id: "w-1",
          documentId: "doc-ops",
          route: "families",
          intent: "duct resize",
          unfinished: 2,
        },
        {
          id: "w-2",
          documentId: "doc-ops",
          route: "schedules",
          intent: "schedule marks",
          unfinished: 1,
        },
      ],
    },
    {
      threadId: "fixture-running",
      documents: [
        { id: "doc-l2", name: "Level 2.rvt", availability: "open" },
        { id: "doc-l3", name: "Level 3.rvt", availability: "open" },
        { id: "doc-plant", name: "Plant Room.rvt", availability: "closed" },
      ],
      works: [
        {
          id: "w-3",
          documentId: "doc-l2",
          route: "families",
          intent: "supply path",
          unfinished: 0,
        },
      ],
    },
    {
      threadId: "fixture-ended",
      documents: [{ id: "doc-l1", name: "Level 1.rvt", availability: "closed" }],
      works: [
        {
          id: "w-4",
          documentId: "doc-l1",
          route: "families",
          intent: "duct resize",
          unfinished: 4,
        },
      ],
    },
  ],
} satisfies ThreadWorkSnapshot;
