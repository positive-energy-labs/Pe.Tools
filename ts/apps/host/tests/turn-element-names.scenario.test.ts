import type { Caller } from "@pe/host-contracts/agent";
import {
  fixtureDocumentKey,
  fixtureFence,
} from "../../../packages/host-contracts/tests/agent/document-fixture.ts";
import { mkdtemp } from "../../../tests/isolated-home/storage.ts";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { fixtureNative } from "./fixture-native.ts";
import { selectedAct } from "./effect-test.ts";
import { nativeRecordings } from "./native-recordings.ts";
import {
  readJournalTurnElementNames,
  readTurnElementNames,
  type TurnElementNamesNativeRead,
} from "../src/turn-element-names.ts";

test("turn names use real native HTTP admission, retain their recorded names and keep cross-document ambiguity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pe-element-names-recorded-"));
  const native = await fixtureNative(dir, "retained-revit.detail.elements");
  await native.connect();
  const http = native.actions();
  const body = nativeRecordings("retained-revit.detail.elements").responses[
    "revit.detail.elements"
  ] as { entries: { elementId: number; elementUniqueId: string; name: string }[] };
  const ids = body.entries.map((entry) => entry.elementId);
  const request = { kind: "turn-element-names" as const, thread: "thread", turnId: "turn", ids };
  const other = {
    key: fixtureDocumentKey("C:/other.rvt"),
    fence: fixtureFence({ openId: "other-open" }),
  };
  const closedDocument = {
    key: fixtureDocumentKey("closed"),
    fence: fixtureFence({ openId: "closed-open" }),
  };
  const pinned = { thread: "thread", turnId: "turn", targets: [selectedAct], complete: true };
  // HTTP envelope adaptation only. Native values and confirmed targets come from production doors.
  const requested: Array<Parameters<TurnElementNamesNativeRead>[2]> = [];
  const read = async (
    key: Parameters<TurnElementNamesNativeRead>[0],
    request: Parameters<TurnElementNamesNativeRead>[1],
    ref: Parameters<TurnElementNamesNativeRead>[2],
    caller?: Caller,
  ) => {
    requested.push(ref);
    const response = await http.request(
      new Request("http://host/call", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pe-document-key": encodeURIComponent(ref.key),
        },
        body: JSON.stringify({ key, request }),
      }),
      caller,
    );
    if (!response.ok) throw Error(await response.text());
    return {
      value: await response.json(),
      target: {
        ranOn: {
          key: fixtureDocumentKey(
            decodeURIComponent(response.headers.get("x-pe-resolved-document-key")!),
          ),
          fence: JSON.parse(decodeURIComponent(response.headers.get("x-pe-resolved-fence")!)),
        },
      },
    };
  };
  try {
    const none = await readJournalTurnElementNames(native.journal, request, read);
    expect(none.entries).toEqual(
      ids.map((elementId) => ({ state: "unresolved", elementId, reason: "no-targets" })),
    );
    expect(native.calls).toEqual([]);
    await native.journal.recordTurnDocumentRead(
      {
        kind: "pea",
        context: "turn-context",
        thread: request.thread,
        run: { thread: request.thread, turn: "other-turn" },
      },
      other,
    );
    await read(
      "revit.detail.elements",
      { query: { kind: "ElementReferences", elementIds: ids } },
      selectedAct,
      {
        kind: "pea",
        context: "turn-context",
        thread: request.thread,
        run: { thread: request.thread, turn: request.turnId },
      },
    );
    requested.length = 0;
    const taken = await readJournalTurnElementNames(native.journal, request, read);
    expect(taken.snapshot.targets).toEqual([selectedAct]);
    expect(requested).toEqual([selectedAct]);
    expect(taken.entries).toEqual(
      body.entries.map((entry) => ({
        state: "resolved",
        elementId: entry.elementId,
        uniqueId: entry.elementUniqueId,
        name: entry.name.trim(),
        target: selectedAct,
      })),
    );
    const count = native.calls.length;
    expect(
      (await readTurnElementNames(pinned, request, read, JSON.parse(JSON.stringify(taken))))
        .entries,
    ).toEqual(taken.entries);
    expect(native.calls).toHaveLength(count);
    // The same saved observation at two pinned lifetimes tests identity policy, not Revit census semantics.
    const two = await readTurnElementNames(
      { ...pinned, targets: [selectedAct, other] },
      request,
      read,
    );
    expect(two.entries).toEqual(ids.map((elementId) => ({ state: "ambiguous", elementId })));
    const closed = await readTurnElementNames(
      { ...pinned, targets: [selectedAct, closedDocument] },
      request,
      read,
    );
    expect(closed.entries).toEqual(
      ids.map((elementId) => ({ state: "unresolved", elementId, reason: "read-unavailable" })),
    );
    const before = native.calls.length;
    expect(
      (await readTurnElementNames({ ...pinned, complete: false }, request, read)).entries,
    ).toEqual(
      ids.map((elementId) => ({ state: "unresolved", elementId, reason: "evidence-incomplete" })),
    );
    await expect(
      readTurnElementNames(pinned, { ...request, turnId: "other" }, read),
    ).rejects.toThrow("document evidence");
    expect(native.calls).toHaveLength(before);
  } finally {
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});
// UNPROVEN[no recording]: malformed native names, unexpected ids, overlong names and false target confirmations.
