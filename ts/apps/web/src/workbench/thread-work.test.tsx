import { expect, test } from "vite-plus/test";
import { threadWorkSnapshotSchema } from "@pe/agent-contracts";
import { CHAT_SEED_THREAD_WORK } from "../design-system/chat-examples";
import { documentsLabel, leadWork } from "./thread-work";

test("the fixture uses published Work keys and leads with the most unfinished Work", () => {
  const snapshot = threadWorkSnapshotSchema.parse(CHAT_SEED_THREAD_WORK);
  const thread = snapshot.threads.find(({ works }) => works.length > 1)!;
  expect(documentsLabel(thread)).toBe(thread.documents[0]?.name);
  expect(leadWork(thread)?.unfinished).toBe(
    Math.max(...thread.works.map(({ unfinished }) => unfinished)),
  );
});
