import { describe, expect, it } from "vite-plus/test";
import { fixtureDocumentKey } from "../../../../packages/agent-contracts/tests/document-fixture.ts";
// Builtins lease in explicitly, as in `routes/__root.tsx`.
import { registerBuiltinContributions } from "../shell/builtin-contributions";

registerBuiltinContributions();

import {
  actionReceiptSchema,
  memberWork,
  podMemberCode,
  catalogWorkCommands,
  catalogWorkSpecs,
} from "@pe/agent-contracts";

import { CallRef, ItemRef, SessionRef } from "@pe/agent-contracts/pea-session";
import type { Schema } from "effect";
import { CHAT_SEEDS } from "#/design-system/chat-examples";
import {
  groupSummary,
  peTool,
  sessionMessages,
  toolCaption,
  toolLabel,
  type Shown,
  type ToolCall,
} from "./transcript";

/** One finished tool item in a session, typed as the host sends it. */
const toolSession = (tool: {
  server?: string;
  name: string;
  label: string;
  title: string;
  input: Record<string, unknown>;
  output?: typeof Schema.Json.Type;
}) => ({
  ...CHAT_SEEDS.new.work,
  runs: [],
  items: [
    {
      kind: "tool" as const,
      ref: ItemRef.make("item"),
      call: CallRef.make("call"),
      run: { thread: SessionRef.make("thread"), turn: "turn" },
      phase: "done" as const,
      ...tool,
    },
  ],
});
import { browserHandoffOf } from "./browser-handoff";
import {
  actionCall,
  actionPlace,
  actionRoute,
  capturedPlace,
  proposedRecord,
  receiptRoute,
} from "./chat-plugins";

const member = { pod: "mechanical", path: "settings/family.json" };
/** The /pods Page a member opens on: the member as its one subject. */
const memberPage = { member: { kind: "ids", ids: [podMemberCode(member)] } };
const workspace = {
  binding: "workspace" as const,
  route: "pods",
  target: null,
  work: memberWork(member),
};
const settingsReceipt = (request: Record<string, unknown>, work = true) =>
  actionReceiptSchema.parse({
    id: "settings-observation",
    key: "settings.observe",
    input: request,
    consumes: work
      ? [
          {
            kind: "work",
            probe: { handle: { key: workspace, revision: 4 }, paths: [["fields"]] },
            expected: {},
          },
        ]
      : [],
    target: { kind: "host" },
    caller: { kind: "human", via: "local" },
    basis: { kind: "human" },
    state: "succeeded",
    result: { envelope: { revision: 5 } },
    steps: [],
    recovery: [],
    prepared: { state: "ready", value: {} },
    startedAt: "2026-10-26T00:00:00.000Z",
  });

describe("chat plugin records", () => {
  it("an action records the owner that declares its verb and opens only a web Place", () => {
    expect(actionRoute("takeoffs.adopt")).toBe("takeoffs");
    expect(actionRoute("rooms.merge")).toBe("rooms");
    expect(actionRoute("settings.write")).toBe("pods");
    expect(actionRoute("settings.observe")).toBe("pods");
    const machine = "machine-controls";
    expect(actionRoute("instances.open")).toBe(machine);
    expect(capturedPlace(machine, { binding: "host", route: machine, target: null }, {})).toEqual({
      ok: false,
      refusal: "Machine has no web Place.",
    });
    // Route-free Work owns its commands without a Page (ADR 0030 rule 2).
    for (const [key, command] of Object.entries(catalogWorkCommands)) {
      expect(
        Object.values(catalogWorkSpecs).some((spec) => spec.route === command.work.route),
      ).toBe(true);
      expect(actionRoute(key)).toBeNull();
    }
    // No pane declares these: the record keeps its receipt link instead of inventing an owner.
    expect(actionRoute("takeoffs.sync")).toBeNull();
    expect(actionRoute("schedule.nonexistent")).toBeNull();
    expect(actionRoute("pod.list")).toBeNull();
    expect(actionRoute("takeoffs")).toBeNull();
  });

  it("a findings.say names the route whose Work its receipt consumed, never the first route that declares findings (gate-1ebf1fb1: 'Pea ran write in Families' on a fan port)", () => {
    const consumed = (route: string) =>
      ({
        consumes: [
          {
            kind: "work",
            probe: {
              handle: { key: { binding: "address", route, target: "c:/model.rvt" }, revision: 1 },
            },
          },
        ],
      }) as never;
    // No route declares the findings command (the mount adds it to each): the key alone names no route.
    expect(actionRoute("findings.say")).toBeNull();
    expect(receiptRoute("findings.say", consumed("fans"))).toBe("fans");
    expect(receiptRoute("findings.say", consumed("families"))).toBe("families");
    // Pea's write through the findings Work handle came from no route; the line names none.
    expect(receiptRoute("findings.say", consumed("findings"))).toBeNull();
    expect(receiptRoute("findings.say", undefined)).toBeNull();
  });

  it("host-only settings receipts retain their exact member and Work without a chat document", () => {
    expect(actionPlace("pods", settingsReceipt({ member }))).toMatchObject({
      ok: true,
      page: memberPage,
      carry: { target: "", work: workspace.work },
    });
    // A source input cannot redirect a receipt whose durable Work key names another member.
    expect(
      capturedPlace("pods", workspace, { pod: "other", path: "settings/other.json" }),
    ).toMatchObject({ ok: true, page: memberPage, carry: { work: workspace.work } });
    expect(actionPlace("pods", settingsReceipt({ member }, false))).toMatchObject({ ok: false });
    expect(
      capturedPlace("pods", { binding: "host", route: "pods", target: null }, {}),
    ).toMatchObject({
      ok: false,
      refusal: "This result doesn’t identify a specific item in the Pod.",
    });
  });

  it("counts repeated edits of a member field once and opens exact host-only member Work", () => {
    const record = proposedRecord(
      "pe_do",
      {
        key: "route:pods.edit",
        workspaceId: workspace.work,
        expectedRevision: 4,
        input: {
          patches: [
            { op: "set", path: ["fields", "/name", "edit"], value: { value: "New name" } },
            { op: "set", path: ["fields", "/name", "edit", "value"], value: "Final name" },
            {
              op: "set",
              path: ["fields", "/edit", "edit"],
              value: { value: "Optional field" },
            },
          ],
        },
      },
      { ok: true, target: { session: null, document: null }, result: { revision: 5 } },
    );
    expect(record).toMatchObject({
      changes: 2,
      subject: workspace.work,
      place: { ok: true, page: memberPage, carry: { target: "", work: workspace.work } },
    });
  });

  it("records root cells and domain maps without mistaking a cell key for its rung", () => {
    const documentKey = fixtureDocumentKey("original-session/original-open");
    const record = proposedRecord(
      "pe_do",
      {
        key: "route:duct-systems.edit",
        expectedRevision: 2,
        input: {
          system: "AHU-1",
          patches: [
            { op: "set", path: ["localRate", "edit"], value: { value: 0.08 } },
            { op: "set", path: ["localRate", "edit", "value"], value: 0.1 },
            { op: "set", path: ["roles", "edit", "edit"], value: { value: { role: "fan" } } },
          ],
        },
      },
      { ok: true, target: { session: "original-session", document: "Original.rvt", documentKey } },
    );
    expect(record).toMatchObject({
      changes: 2,
      place: {
        ok: true,
        page: { system: { kind: "ids", ids: ["system-name:AHU-1"] } },
        carry: { target: documentKey },
      },
    });
  });
});

// Review 2026-12-01: a plain label must never change which calls get Pe's cards. Payloads follow
// the shapes captured from the 0.7.36 field engine store (Codex: `pea.pe_do`, its result one text
// block of JSON) and the engine's Claude adapter source (`{ content }` with the text as a string).
describe("Pe's cards follow the server, not the label", () => {
  const receipt = JSON.stringify({
    ok: true,
    key: "op:instances.open",
    kind: "op",
    target: { session: null },
    result: { state: "accepted", id: "action-1", key: "op:instances.open", acceptance: "queued" },
  });
  const call = (server: string | undefined, output: typeof Schema.Json.Type) => {
    const [message] = sessionMessages(
      toolSession({
        ...(server ? { server } : {}),
        name: "pe_do",
        label: "Do",
        title: "",
        input: { key: "op:instances.open", input: {} },
        output,
      }),
    );
    const part = message!.parts[0]!;
    if (part.type !== "tool-call") throw Error("not a tool call");
    return part.call;
  };
  const card = (tool: ReturnType<typeof call>) => {
    const name = peTool(tool);
    return name ? actionCall(name, tool.args, tool.result) : null;
  };

  it("Codex: Pe's own pe_do draws its receipt", () => {
    expect(card(call("pea", [{ type: "text", text: receipt }]))?.id).toBe("action-1");
  });
  it("Claude: the adapter's string content still draws the receipt", () => {
    expect(card(call("pea", { content: receipt }))?.id).toBe("action-1");
  });
  it("another server's pe_do with a receipt-shaped result draws no Pe card", () => {
    expect(card(call("acme-tools", [{ type: "text", text: receipt }]))).toBeNull();
    expect(card(call(undefined, [{ type: "text", text: receipt }]))).toBeNull();
  });
});

// Review probe (2026-12-01): a 240-character command reached the collapsed group's line. The line
// takes only the capped label and caption; the command stays in the call's details.
it("a collapsed tool group never shows the raw command and is capped", () => {
  const command = `rg ${"x".repeat(237)}`;
  const line = (title: string) => {
    const [message] = sessionMessages(
      toolSession({ name: "command_execution", label: "Run a command", title, input: { command } }),
    );
    const part = message!.parts[0]!;
    if (part.type !== "tool-call") throw Error("not a tool call");
    return groupSummary(part.call);
  };
  expect(line("")).toBe("Run a command");
  expect(line("y ".repeat(200)).length).toBeLessThanOrEqual(120);
  expect(line("")).not.toContain("rg x");
});

it("tool text is built only at its fixed caps", () => {
  // @ts-expect-error no constructor takes a length: `shown(text, 240)` cannot be written
  toolLabel("x", 240);
  // @ts-expect-error a raw string is not capped text
  const raw: Shown = "acme.sync_sheet_index";
  void raw;
  expect(toolLabel("x".repeat(300))).toHaveLength(60);
  expect(toolCaption("x".repeat(300))).toHaveLength(120);
});

// After the merge with main: the browser handoff is Pe's own browser_takeover, found by server and
// name, never by a raw tool title another server could also use.
it("only Pe's own browser_takeover offers the handoff", () => {
  const call = (server: string | undefined, done: boolean): ToolCall => ({
    id: "c",
    ...(server ? { server } : {}),
    name: "browser_takeover",
    label: toolLabel("Hand the browser to you"),
    args: {},
    images: [],
    run: { thread: SessionRef.make("t"), turn: "u" },
    ...(done ? { status: "completed" } : { status: "in_progress" }),
  });
  expect(browserHandoffOf(call("pea", true))).toEqual({ thread: "t", turn: "u" });
  expect(browserHandoffOf(call("pea", false))).toBeUndefined();
  expect(browserHandoffOf(call("acme", true))).toBeUndefined();
  expect(browserHandoffOf(call(undefined, true))).toBeUndefined();
});

// Verifier repro (34deb923): a completed call with a 192-character path showed the full input path
// and the full result document in its closed row.
it("a closed tool row shows only capped words; the full path stays in the details", async () => {
  const { closedCallFace } = await import("./moments");
  const path = `C:/Projects/${"Level 2 Mechanical Coordination ".repeat(6)}`.slice(0, 188) + ".rvt";
  expect(path).toHaveLength(192);
  const face = closedCallFace({
    id: "c",
    server: "pea",
    name: "read_document",
    label: toolLabel("Read a document"),
    args: { path },
    target: path,
    images: [],
    status: "completed",
    result: { target: { document: path } },
  });
  const shown = [face.label, face.detail?.text, face.note, face.target].filter(
    (text): text is NonNullable<typeof text> => text !== undefined,
  );
  expect(shown.length).toBeGreaterThan(1);
  for (const text of shown) {
    expect(text.length).toBeLessThanOrEqual(120);
    expect(text).not.toContain(path);
  }
});

it("the closed row's props take capped text only", () => {
  // @ts-expect-error a raw path cannot be a closed row's detail
  const raw: import("./moments").ClosedFace = { label: toolLabel("x"), target: "C:/raw.rvt" };
  void raw;
});
