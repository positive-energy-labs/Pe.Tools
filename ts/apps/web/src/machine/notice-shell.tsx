import type { Machine } from "@pe/host-contracts/agent";
import { useResourceReading } from "#/host/environment-state";
import { NoticeCard } from "./notice";

export function NoticeShell() {
  const reading = useResourceReading<Machine>({ kind: "machine" });
  return <NoticeCard reading={reading} fixture={false} />;
}
