import { useEffect, useRef, useState } from "react";
import {
  browserHandbackPath,
  browserHandoffPath,
  browserHandoffReading,
  browserHandoffState,
  handedBack,
  personHasControl,
  type BrowserHandoff,
} from "@pe/agent-contracts/browser";
import type { RunRef } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { hostFetch, isMissingHostContext } from "@pe/web-kernel/host/runtime";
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
  const [expired, setExpired] = useState(false);
  const [unreachable, setUnreachable] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let handoff: string | undefined;
    let retry = 1000;
    let failedRenewals = 0;
    const refresh = async () => {
      const current = revision.current;
      try {
        const lookup = new URLSearchParams(handoff ? { thread, handoff } : { thread, turn });
        const url = `${browserHandoffPath}?${lookup}`;
        const response = await hostFetch(url, { signal: abort.signal });
        if (!response.ok) {
          if (await isMissingHostContext(response)) {
            // hostFetch already renewed and retried this poll before returning the refusal.
            if (++failedRenewals === 3) {
              if (!abort.signal.aborted) setUnreachable(true);
              return;
            }
            throw Error("Couldn't reach Pe.Tools. Retrying.");
          }
          throw Error("This handoff is available on the computer with the browser.");
        }
        const reading = browserHandoffReading.parse(await response.json());
        if (!abort.signal.aborted) {
          retry = 1000;
          if (revision.current === current) {
            setError(undefined);
            setState(reading.state);
            setExpired(reading.state === "closed" && reading.reason === "expired");
            if (reading.state !== "closed") {
              handoff = reading.request.handoff;
              setRequest(reading.request);
            }
          }
          if (reading.state !== "closed") timer = setTimeout(refresh, 3000);
        }
      } catch (cause) {
        if (!abort.signal.aborted) {
          if (revision.current === current)
            setError(
              cause instanceof Error ? cause.message : "Could not read this browser handoff.",
            );
          timer = setTimeout(refresh, retry);
          retry = Math.min(retry * 2, 30_000);
        }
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
      const handback = action === "handback";
      const response = await hostFetch(handback ? browserHandbackPath : browserHandoffPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ thread, handoff, ...(!handback && { action }) }),
      });
      const payload = await response.json();
      if (!response.ok)
        throw Error(
          typeof payload?.text === "string"
            ? payload.text
            : "Could not complete the browser action. Try again.",
        );
      const result = browserHandoffState.parse(payload);
      setState(result.state);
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
        {unreachable
          ? "Couldn't reach Pe.Tools — reopen this chat"
          : state === personHasControl
            ? request?.reason === "sign-in"
              ? "Sign in in the browser window, then hand it back to Pea. Pea stays signed in for later chats until you clear its browser in Settings."
              : "Finish in the browser window, then hand it back to Pea."
            : state === handedBack
              ? "Browser handed back to Pea."
              : state === "closed"
                ? expired
                  ? "The browser handoff expired, and Pea closed the window."
                  : "Pea’s browser window has closed."
                : "Checking browser handoff…"}
      </span>
      {!unreachable && error ? <span data-tone="caution">{error}</span> : null}
      {!unreachable && state === personHasControl ? (
        <div className="flex flex-wrap gap-1">
          <Button label="Show browser" busy={busy} onPress={() => act("focus")}>
            Show browser
          </Button>
          <Button label="Hand back to Pea" busy={busy} onPress={() => act("handback")}>
            Hand back to Pea
          </Button>
          <Button label="Stop browser" busy={busy} onPress={() => act("stop")}>
            Stop browser
          </Button>
        </div>
      ) : null}
    </div>
  );
}
