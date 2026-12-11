import type { Machine } from "@pe/host-contracts/agent";
import { useResourceReading } from "#/host/environment-state";
import { NoticeCard } from "./notice";

/** Only receipt controls: no panel navigation, route body, attention UI or device pairing. */
export function NoticeShell() {
  const reading = useResourceReading<Machine>({ kind: "machine" });
  return <NoticeCard reading={reading} fixture={false} />;
}
