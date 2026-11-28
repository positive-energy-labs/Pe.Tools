import { useEffect, useRef, useState } from "react";
import type { AgentSettingsSnapshot } from "@pe/agent-contracts/agent-settings";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { peClient } from "#/host/pe-client";
import { ProviderSettings } from "./provider-settings";
export function MachineAgentSettings({ stale, remote }: { stale: boolean; remote: boolean }) {
  const [snapshot, setSnapshot] = useState<AgentSettingsSnapshot | null>();
  const [error, setError] = useState(false);
  const revision = useRef(0);
  const saving = useRef(false);
  useEffect(() => {
    if (!remote) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const observed = revision.current;
      try {
        if (saving.current) return;
        const next = await peClient.call("agent-settings.get", {}, { signal: request.signal });
        if (!request.signal.aborted && revision.current === observed) {
          setSnapshot(next);
          setError(false);
        }
      } catch {
        if (!request.signal.aborted && revision.current === observed) setError(true);
      } finally {
        if (!request.signal.aborted) timer = setTimeout(() => void read(), 1500);
      }
    };
    void read();
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  }, [remote]);
  if (!remote) return <OutcomeLine kind="refused" label="Agent settings require the host" />;
  if (!snapshot)
    return error || snapshot === null ? (
      <OutcomeLine kind="error" label="Agent settings unavailable" />
    ) : (
      <OutcomeLine kind="busy" label="Reading agent settings" />
    );
  return (
    <>
      {error ? <OutcomeLine kind="error" label="Waiting for current provider status" /> : null}
      <ProviderSettings
        snapshot={snapshot}
        disabled={stale || error}
        apply={async (body) => {
          saving.current = true;
          revision.current += 1;
          try {
            setSnapshot(await peClient.call("agent-settings.act", { body }));
          } finally {
            saving.current = false;
          }
        }}
      />
    </>
  );
}
