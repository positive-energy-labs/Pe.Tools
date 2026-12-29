import { expect, test } from "vite-plus/test";
import { documentActOf, processOf, type OpenDocument } from "./session";

test("session commands preserve the SDK's 100 ns process identity", () => {
  const process = { pid: 72, startTimeUtcTicks: "638355968000001234" };
  expect(processOf({ process })?.processStartUtc).toBe("2023-11-14T22:13:20.0001234Z");
  expect(processOf({ process: { ...process, startTimeUtcTicks: "0" } })).toBeNull();
});

test("sync confirmation follows the document lifetime and Save As epoch, not revisions", () => {
  const document: OpenDocument = {
    key: {
      id: "project-a",
      kind: "project",
      isDetached: false,
      isWorkshared: true,
      isCentral: false,
    },
    isActive: true,
    openedAtUtc: "2026-12-29T12:00:00Z",
    fence: {
      documentKeyId: "project-a",
      openIncarnationId: "revit-1",
      openSequence: 4,
      revisionSequence: 8,
      keyEpoch: 2,
    },
  };
  const act = documentActOf(document);
  expect(act).toEqual({
    key: "project-a",
    fence: { incarnationId: "revit-1", openId: "4", keyEpoch: 2 },
  });
  const after = (change: Partial<OpenDocument["fence"]>) =>
    documentActOf({ ...document, fence: { ...document.fence, ...change } });
  expect(after({ revisionSequence: 9 })).toEqual(act);
  expect(after({ keyEpoch: 3 })).not.toEqual(act);
  expect(after({ openSequence: 5 })).not.toEqual(act);
});
