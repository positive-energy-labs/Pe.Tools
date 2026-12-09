/** Sharing: remote access and device pairing are owned by the single host server. */
import type { Machine } from "@pe/agent-contracts";

export function ShareSettings(_props: { machine: Machine; fixture: boolean; stale: boolean }) {
  return (
    <div className="flex flex-col gap-2" aria-label="sharing settings">
      <p className="text-ink-2">Remote access and device pairing are managed by the host server.</p>
    </div>
  );
}
