import { BrowserError, connectBrowser, listBrowsers, type BrowserSession } from "@pe/browser";
import { lastCopied, observe } from "./host.ts";

const from = "google-chat";

async function chatPage(fromMs: number, pageSize: number) {
  if (location.protocol === "about:") return "loading";
  if (location.hostname !== "chat.google.com") return null;
  const held = window as unknown as {
    peChat?: { done: boolean; value: Awaited<ReturnType<typeof read>> };
  };
  if (!held.peChat) {
    const job = { done: false, value: null as Awaited<ReturnType<typeof read>> };
    held.peChat = job;
    void read()
      .then(
        (value) => (job.value = value),
        () => (job.value = null),
      )
      .finally(() => (job.done = true));
  }
  return held.peChat.done ? held.peChat.value : "loading";
  async function read() {
    const dig = (value: unknown, ...path: number[]) =>
      path.reduce<unknown>((node, index) => (Array.isArray(node) ? node[index] : undefined), value);
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    const deadline = Date.now() + 30_000;
    const listed = () =>
      document.querySelectorAll('[role="listitem"][data-group-id][data-display-timestamp]');
    while (!listed().length) {
      if (Date.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const globals = (window as unknown as { WIZ_global_data?: Record<string, unknown> })
      .WIZ_global_data;
    const token = globals?.SMqcke;
    if (typeof token !== "string") return null;
    const account = /\/u\/(\d+)\//.exec(location.pathname)?.[1] ?? "0";
    const call = async (method: string, body: unknown[]): Promise<unknown> => {
      body[99] = [0, 3, 1, "en"];
      const response = await fetch(`/u/${account}/api/${method}?c=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Framework-Xsrf-Token": token },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${method} ${response.status}`);
      return JSON.parse((await response.text()).replace(/^\)\]\}'\n?/, ""));
    };
    const nameOf = (item: Element) =>
      (
        item.querySelector("bdi")?.textContent ||
        Array.from(item.querySelectorAll('[translate="no"]'), (part) => part.textContent).join(", ")
      )
        .trim()
        .slice(0, 256);
    const recent = () =>
      Array.from(listed()).filter(
        (item) => Number(item.getAttribute("data-display-timestamp")) >= fromMs,
      );
    const named = Date.now() + 5_000;
    while (Date.now() < named && recent().some((item) => !nameOf(item)))
      await new Promise((resolve) => setTimeout(resolve, 250));
    const conversations = new Map<
      string,
      { id: string; name: string | null; truncated: boolean }
    >();
    for (const item of recent()) {
      const group = item.getAttribute("data-group-id") ?? "";
      if (!/^(dm|space)\/[\w-]+$/.test(group) || conversations.has(group)) continue;
      conversations.set(group, { id: group, name: nameOf(item) || null, truncated: false });
    }
    const messages: { id: string; conversation: string; topic: string; by: string; at: number }[] =
      [];
    const queue = [...conversations.values()];
    const worker = async () => {
      for (let next = queue.pop(); next; next = queue.pop()) {
        const [kind, key] = next.id.split("/");
        const group = kind === "dm" ? [null, null, [key]] : [[key]];
        const answer = await call("list_topics", [
          null,
          pageSize,
          null,
          null,
          [3, 4],
          1000,
          pageSize,
          group,
          null,
          null,
          2,
        ]);
        const topics = list(dig(answer, 0, 1));
        let oldest = Infinity;
        for (const topic of topics) {
          for (const entry of list(dig(topic, 6))) {
            const at = Math.floor(Number(dig(entry, 2)) / 1000);
            const by = dig(entry, 1, 0, 0);
            const messageId = dig(entry, 0, 1);
            if (
              !Number.isSafeInteger(at) ||
              typeof by !== "string" ||
              typeof messageId !== "string"
            )
              continue;
            oldest = Math.min(oldest, at);
            if (at < fromMs) continue;
            messages.push({
              id: messageId,
              conversation: next.id,
              topic: String(dig(topic, 0, 1) ?? messageId),
              by,
              at,
            });
          }
        }
        next.truncated = topics.length >= pageSize && oldest >= fromMs;
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    const ids = [...new Set(messages.map((entry) => entry.by))];
    const people: { id: string; name: string }[] = [];
    if (ids.length) {
      const members = await call("get_members", [ids.map((user) => [[user]])]);
      for (const member of list(dig(members, 0, 1))) {
        const userId = dig(member, 0, 0, 0);
        const label = dig(member, 0, 1);
        if (typeof userId === "string" && typeof label === "string" && label)
          people.push({ id: userId, name: label.slice(0, 256) });
      }
    }
    const self = globals?.S06Grb;
    return {
      self: typeof self === "string" && /^\d+$/.test(self) ? self : null,
      conversations: [...conversations.values()],
      people,
      messages,
    };
  }
}

async function readGoogleChat(
  session: BrowserSession,
  fromMs: number,
  pageSize = 500,
) {
  const open = (await session.targets())
    .map((target) => /^https:\/\/(?:chat|mail)\.google\.com\/.*?\bu\/(\d+)\//.exec(target.url))
    .find(Boolean);
  const created = (await session.sendRaw("Target.createTarget", {
    url: `https://chat.google.com/u/${open?.[1] ?? "0"}/app/home`,
    background: true,
    hidden: true,
  })) as { targetId: string };
  try {
    const page = await session.page({ targetId: created.targetId });
    const deadline = Date.now() + 180_000;
    for (;;) {
      try {
        const result = await page.evaluate(chatPage, fromMs, pageSize);
        if (result !== "loading") return result;
        if (Date.now() > deadline) return null;
      } catch (error) {
        if (!(error instanceof BrowserError) || error.code !== "ProtocolError") throw error;
        if (Date.now() > deadline) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {
    await session.sendRaw("Target.closeTarget", { targetId: created.targetId }).catch(() => {});
  }
}

const now = Date.now();
const last = await lastCopied(from);
const fromMs = last === null ? now - 14 * 86_400_000 : last - 600_000;
let failure: unknown;
for (const info of await listBrowsers()) {
  if (!info.viaRelay) continue;
  const session = await connectBrowser(info.id).catch(() => undefined);
  if (!session) continue;
  const value = await readGoogleChat(session, fromMs)
    .catch((error: unknown) => {
      failure = error;
      return null;
    })
    .finally(() => session.disconnect());
  if (!value) continue;
  const named = (list: { id: string; name: string | null }[]) =>
    new Map(list.map((each) => [each.id, each.name]));
  const conversations = named(value.conversations);
  const people = named(value.people);
  await observe(
    from,
    value.messages.map(({ id, conversation, topic, by, at }) => ({
      id: `${conversation}/${id}`,
      at,
      through: at,
      kind: "message",
      title: conversations.get(conversation) ?? "",
      data: {
        conversation,
        space: conversation.startsWith("space/"),
        topic,
        by: people.get(by) ?? null,
        self: by === value.self,
      },
    })),
    fromMs,
  );
  process.exit(0);
}
if (failure) throw failure;
