import { describe, expect, it } from "vite-plus/test";
import type { ActionReceipt, DocumentKey, WorkEdit, WorkKey } from "@pe/host-contracts/agent";
import { projectWorks } from "../src/journal/work-timeline.ts";

const DOC = "doc:rvt-1" as DocumentKey;
const WORK: WorkKey = { binding: "document", route: "families", target: DOC };
const CALLER = { kind: "human" as const, via: "local" as const, login: "user-1" };
const AUTHOR = "human:user-1";

function makeWork() {
  const edits: WorkEdit[] = [
    {
      revision: 1,
      base: 0,
      author: AUTHOR,
      record: {
        kind: "apply",
        actor: CALLER,
        at: 1000,
        label: "Edit A",
        changes: [{ path: ["a"], before: undefined, after: 1, created: 1 }],
      },
    },
    {
      revision: 2,
      base: 1,
      author: AUTHOR,
      record: {
        kind: "apply",
        actor: CALLER,
        at: 2000,
        label: "Edit B",
        changes: [{ path: ["b"], before: undefined, after: 2, created: 1 }],
      },
    },
  ];
  return {
    key: WORK,
    revision: 2,
    doc: { a: 1, b: 2 },
    edits,
  };
}

function makeIncompleteReceipt(retirements: ActionReceipt["retirements"]): ActionReceipt {
  return {
    id: "rcpt-1",
    key: "families.apply",
    caller: CALLER,
    state: "incomplete",
    startedAt: "2026-01-01T00:00:03.000Z",
    consumes: [
      {
        kind: "work",
        probe: {
          handle: { key: WORK, revision: 2 },
          paths: [["a"], ["b"]],
        },
      },
    ],
    retirements,
    effects: [],
  } as unknown as ActionReceipt;
}

describe("projectWorks incomplete receipt barriers", () => {
  it("keeps fail-closed undo barrier on item.probe.paths when retirements is 'none'", () => {
    const result = projectWorks([makeWork()], [makeIncompleteReceipt("none")], AUTHOR);
    expect(result.undo?.refusal).toContain("rcpt-1");
    const editRows = result.rows.filter((r) => r.kind === "edit");
    expect(editRows).toHaveLength(2);
    expect(
      editRows.every(
        (r) =>
          r.kind === "edit" &&
          r.state === "blocked" &&
          r.blockedBy !== undefined &&
          "receipt" in r.blockedBy &&
          r.blockedBy.receipt === "rcpt-1",
      ),
    ).toBe(true);
  });

  it("keeps fail-closed undo barrier on item.probe.paths when retirements is 'unrecorded'", () => {
    const result = projectWorks([makeWork()], [makeIncompleteReceipt("unrecorded")], AUTHOR);
    expect(result.undo?.refusal).toContain("rcpt-1");
    const editRows = result.rows.filter((r) => r.kind === "edit");
    expect(editRows).toHaveLength(2);
    expect(
      editRows.every(
        (r) =>
          r.kind === "edit" &&
          r.state === "blocked" &&
          r.blockedBy !== undefined &&
          "receipt" in r.blockedBy &&
          r.blockedBy.receipt === "rcpt-1",
      ),
    ).toBe(true);
  });

  it("only barriers retired paths when incomplete receipt has array retirements", () => {
    const result = projectWorks(
      [makeWork()],
      [makeIncompleteReceipt([{ work: WORK, route: WORK.route, paths: [["a"]] }])],
      AUTHOR,
    );
    expect(result.undo?.refusal).toBeNull();
    const editA = result.rows.find((r) => r.kind === "edit" && r.revision === 1);
    const editB = result.rows.find((r) => r.kind === "edit" && r.revision === 2);
    expect(editA?.kind === "edit" && editA.state).toBe("blocked");
    expect(
      editA?.kind === "edit" &&
        editA.blockedBy !== undefined &&
        "receipt" in editA.blockedBy &&
        editA.blockedBy.receipt,
    ).toBe("rcpt-1");
    expect(editB?.kind === "edit" && editB.state).toBe("applied");
    expect(editB?.kind === "edit" && editB.blockedBy).toBeUndefined();
  });
});
