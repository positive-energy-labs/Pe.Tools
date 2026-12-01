import { useEffect, useRef, useState } from "react";
import {
  browserHandoffPath,
  browserHandoffReading,
  browserHandoffState,
  handedBack,
  personHasControl,
  type BrowserHandoff,
} from "@pe/agent-contracts/browser";
import type { RunRef } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { hostFetch } from "@pe/web-kernel/host/runtime";
import { sessionPorts } from "./session-ports";
import type { ToolCall } from "./transcript";

export function browserHandoffOf(call: ToolCall) {
  if (
    call.status !== "completed" ||
    !["pea.browser_takeover", "mcp__pea__browser_takeover"].includes(call.title)
  )
    return undefined;
  // The engine's live transcript can omit tool output. The completed request identifies its run.
  return call.run;
}

export function BrowserHandoffControl({ run }: { run: RunRef }) {
  const { thread, turn } = run;
  const [request, setRequest] = useState<BrowserHandoff>();
  const [state, setState] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const url = `${browserHandoffPath}?${new URLSearchParams({ thread, turn })}`;
    const refresh = async () => {
      const current = revision.current;
      try {
        const response = await hostFetch(url, { signal: abort.signal });
        if (!response.ok)
          throw Error("This handoff is available on the computer with the browser.");
        const reading = browserHandoffReading.parse(await response.json());
        if (!abort.signal.aborted) {
          if (revision.current === current) {
            setState(reading.state);
            if (reading.state !== "closed") setRequest(reading.request);
          }
          if (reading.state !== "closed") timer = setTimeout(refresh, 3000);
        }
      } catch (cause) {
        if (!abort.signal.aborted && revision.current === current)
          setError(cause instanceof Error ? cause.message : "Could not read this browser handoff.");
      }
    };
    void refresh();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [thread, turn]);

  const act = async (action: "focus" | "handback" | "stop") => {
    if (!request) return;
    const { handoff } = request;
    revision.current++;
    setBusy(true);
    setError(undefined);
    try {
      const response = await hostFetch(browserHandoffPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ thread, handoff, action }),
      });
      if (!response.ok) throw Error("Could not complete the browser action. Try again.");
      const result = browserHandoffState.parse(await response.json());
      setState(result.state);
      if (action !== "handback" || result.state !== handedBack) return;
      const resumed = await sessionPorts.agent.send({
        session: thread,
        draftRevision: handoff,
        text: `I handed the browser back to you. Call browser_resume with handoff ${handoff} and continue.`,
        attachments: [],
        context: {},
      });
      if (!resumed.ok) throw Error(resumed.detail);
      setSent(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete the browser handoff.");
    } finally {
      revision.current++;
      setBusy(false);
    }
  };

  return (
    <div className="hairline-l-faint flex flex-col gap-1 pl-2" aria-label="Browser handoff">
      <span role="status">
        {state === personHasControl
          ? request?.reason === "sign-in"
            ? "Sign in in the browser window, then hand it back to Pea."
            : "Finish in the browser window, then hand it back to Pea."
          : state === handedBack || sent
            ? "Browser handed back to Pea."
            : state === "closed"
              ? "Browser handoff closed."
              : "Checking browser handoff…"}
      </span>
      {error ? <span data-tone="caution">{error}</span> : null}
      {state === personHasControl || (state === handedBack && !sent) ? (
        <div className="flex flex-wrap gap-1">
          {state === personHasControl ? (
            <Button label="Show browser" busy={busy} onPress={() => act("focus")}>
              Show browser
            </Button>
          ) : null}
          <Button
            label={state === handedBack ? "Continue in Pea" : "Hand back to Pea"}
            busy={busy}
            onPress={() => act("handback")}
          >
            {state === handedBack ? "Continue in Pea" : "Hand back to Pea"}
          </Button>
          <Button label="Stop browser" busy={busy} onPress={() => act("stop")}>
            Stop browser
          </Button>
        </div>
      ) : null}
    </div>
  );
}
