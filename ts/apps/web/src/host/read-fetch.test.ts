import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, onTestFinished, test } from "vite-plus/test";
import { createReadFetch } from "@pe/web-kernel/host/read-fetch";

async function held() {
  const waiting: ServerResponse[] = [];
  const server = createServer((_, response) => void waiting.push(response)).listen(0, "127.0.0.1");
  onTestFinished(() => void server.close());
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/actions?id=one`;
  const read = createReadFetch(fetch);
  const text = async (signal?: AbortSignal) => (await read(url, { signal })).text();
  const sent = (count: number) => expect.poll(() => waiting.length).toBe(count);
  return { waiting, text, sent };
}

test("two watchers that abort and read again both get the new answer, and a reader that stays keeps its own", async () => {
  const { waiting, text, sent } = await held();
  const watchers = [new AbortController(), new AbortController()];
  const dropped = watchers.map(({ signal }) => text(signal).catch(() => "aborted"));
  const staying = text();
  await sent(1);
  const again = watchers.map((watcher) => {
    watcher.abort();
    return text();
  });
  await sent(2);
  waiting[0]!.end("running");
  waiting[1]!.end("succeeded");
  expect(await Promise.all([...dropped, staying, ...again])).toEqual([
    "aborted",
    "aborted",
    "running",
    "succeeded",
    "succeeded",
  ]);
  expect(waiting).toHaveLength(2);
});

test("reads at the same time share one request, which ends when its last reader leaves", async () => {
  const { waiting, text, sent } = await held();
  const both = [text(), text()];
  await sent(1);
  waiting[0]!.end("one");
  expect(await Promise.all(both)).toEqual(["one", "one"]);
  expect(waiting).toHaveLength(1);

  const readers = [new AbortController(), new AbortController()];
  const left = readers.map(({ signal }) => text(signal).catch(() => "aborted"));
  await sent(2);
  const closed = once(waiting[1]!, "close");
  for (const reader of readers) reader.abort();
  await closed;
  expect(await Promise.all(left)).toEqual(["aborted", "aborted"]);
});
