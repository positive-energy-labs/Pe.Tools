/**
 * The /design-system/list specimen: virtualized ListView and shared Command picker side by side.
 */
import { useState, type ReactNode } from "react";

import { Command } from "@pe/kit/lang/command";
import { ListView, useList } from "@pe/kit/lang/list";
import { CHAT_SEEDS, CHAT_SEED_THREADS } from "#/design-system/chat-examples";
import { DEMO_PODS } from "#/route/seeds";

const THREADS = [
  ...CHAT_SEED_THREADS,
  ...Object.entries(CHAT_SEEDS).map(([id, seed]) => ({ id, title: seed.title })),
];

const MEMBERS = DEMO_PODS.flatMap((pod) =>
  pod.members.map((m) => ({
    key: `${pod.id}:${m.path}`,
    label: m.path,
    pod: pod.name,
    schema: m.schema,
  })),
);

export function Panel({
  title,
  kind,
  children,
}: {
  title: string;
  kind: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 border-b border-line pb-0.5">
        <span className="t-small t-upper text-ink">{title}</span>
        <span className="face-mono t-small text-ink-mute">{kind}</span>
      </div>
      {children}
    </section>
  );
}

export function ListViewPanel({ say }: { say: (message: string) => void }) {
  const list = useList({
    items: THREADS,
    keyOf: (t) => t.id,
    search: (t) => ({ text: [t.title] }),
    onPick: (item) => say(`opened thread ${item.title}`),
  });
  return (
    <ListView
      list={list}
      aria-label="Threads specimen"
      maxHeight="14rem"
      row={(item) => ({ label: item.title })}
      empty={{ message: "No matching threads", exit: "Clear search" }}
    />
  );
}

export function CommandPanel({ say }: { say: (message: string) => void }) {
  const [selected, setSelected] = useState<string | undefined>();
  const groups = [...new Set(MEMBERS.map((m) => m.pod))].map((pod) => ({
    key: pod,
    label: pod,
    items: MEMBERS.filter((m) => m.pod === pod).map((m) => ({
      value: m.key,
      label: m.label,
      meta: m.schema ?? undefined,
      selected: m.key === selected,
    })),
  }));
  return (
    <Command
      label="Pod members specimen"
      placeholder="Filter pod members…"
      empty="No matching members"
      maxHeight="14rem"
      groups={groups}
      onPick={(item) => {
        setSelected(item.value);
        say(`picked ${item.label}`);
      }}
    />
  );
}
