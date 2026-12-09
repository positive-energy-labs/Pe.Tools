import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Button } from "@pe/kit/lang/button";
import { FactChip } from "@pe/kit/lang/chip";
import { hostDescriptorSchema } from "@pe/host-contracts/host-descriptor";
import { sourceProvenanceSchema, type SourceProvenance } from "@pe/agent-contracts";
import { peClient } from "#/host/pe-client";
import { LoadingContext } from "#/route/loading-context";
import { HOST_READ_WAIT_S } from "#/route/waits";
import { useEnvironmentAccess } from "#/host/environment-state";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
type Access =
  | { kind: "fixture" }
  | { kind: "live" }
  | { kind: "recording"; source: Extract<SourceProvenance, { kind: "recording" }> };
const HostAccess = createContext<Access | null>(null);

export function RecordedSourceChip() {
  const access = useContext(HostAccess);
  if (access?.kind !== "recording") return null;
  const source = access.source;
  return (
    <FactChip
      title={`Build ${source.build}; catalog ${source.catalog}; coverage: ${source.coverage.join(", ")}${source.at === null ? "" : `; at ${source.at}`}${source.truncated ? `; truncated at ${source.truncated.at}: ${source.truncated.reason}` : ""}`}
    >
      Recorded · read only{source.truncated ? " · partial" : ""}
    </FactChip>
  );
}

type DeviceGateProps = {
  name: string;
  guidance: ReactNode;
  children: ReactNode;
};

export function RemoteDeviceGate(props: DeviceGateProps) {
  const { remote } = useEnvironmentAccess();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return !remote ? (
    mounted ? (
      <HostAccess.Provider value={{ kind: "fixture" }}>{props.children}</HostAccess.Provider>
    ) : (
      <LoadingContext name={props.name} says="Opening the example…" />
    )
  ) : (
    <HostDeviceGate {...props} />
  );
}

function HostDeviceGate({ name, guidance, children }: DeviceGateProps) {
  const [state, setState] = useState<Access | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(HOST_READ_WAIT_S * 1000),
    ]);
    const fail = (error: unknown) =>
      current &&
      setError(
        error instanceof DOMException && error.name === "TimeoutError"
          ? `No answer from this host after ${HOST_READ_WAIT_S}s.`
          : message(error),
      );
    const aborted = () => fail(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    void (async (): Promise<Access> => {
      const response = await peClient.response("features.get", {}, { signal });
      if (!response.ok) throw Error(`Host unavailable (${response.status}).`);
      hostDescriptorSchema.parse(await response.json());
      const header = response.headers.get("x-pe-source");
      if (header !== null) {
        const parsed = sourceProvenanceSchema.safeParse(JSON.parse(header));
        if (!parsed.success || parsed.data.kind === "fixture")
          throw Error("Host source is unreadable.");
        if (parsed.data.kind === "recording") return { kind: "recording", source: parsed.data };
      }
      signal.throwIfAborted();
      return { kind: "live" };
    })()
      .then((next) => current && !signal.aborted && setState(next))
      .catch(fail)
      .finally(() => signal.removeEventListener("abort", aborted));
    return () => {
      current = false;
      controller.abort();
    };
  }, [attempt]);
  if (!state)
    return (
      <LoadingContext name={name} says="Connecting to Tools…" error={error}>
        {error ? (
          <Button
            label="Retry connection"
            onClick={() => {
              setError(null);
              setAttempt((value) => value + 1);
            }}
          >
            Retry connection
          </Button>
        ) : null}
        {error && (
          <details>
            <summary>Tutorial</summary>
            {guidance}
          </details>
        )}
        <noscript>Enable JavaScript to connect.</noscript>
      </LoadingContext>
    );
  return <HostAccess.Provider value={state}>{children}</HostAccess.Provider>;
}
