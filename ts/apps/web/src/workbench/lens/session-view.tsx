import { useLayoutEffect, useRef } from "react";
import type { SessionRef, SessionView } from "@pe/agent-contracts/pea-session";
import { Button } from "@pe/kit/lang/button";
import { annotation } from "#/components/anatomy";
import { SessionMoments } from "../moments";

export function SessionLens({
  session,
  open,
}: {
  session?: SessionView;
  open: (ref: SessionRef) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && following.current) element.scrollTop = element.scrollHeight;
  }, [session]);
  return (
    <div {...annotation("frame")}>
      <div
        {...annotation("scroller")}
        ref={scroller}
        onScroll={(event) => {
          const element = event.currentTarget;
          following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
      >
        <div {...annotation("chat")}>
          {session?.lineage.parent ? (
            <Button
              kind="quiet"
              label="Parent session"
              onClick={() => open(session.lineage.parent!)}
            >
              Parent session
            </Button>
          ) : null}
          {session?.children.length ? (
            <ul aria-label="Child sessions" className="hairline-rows">
              {session.children.map((child) => (
                <li key={child.ref} className="flex items-center justify-between gap-2">
                  <Button kind="quiet" label={child.title} onClick={() => open(child.ref)}>
                    {child.title}
                  </Button>
                  <span>
                    {child.kind} · {child.phase}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {session?.background.length ? (
            <ul aria-label="Background tasks" className="hairline-rows">
              {session.background.map((task) => (
                <li key={task.id} className="flex justify-between gap-2">
                  <span>{task.title}</span>
                  <span>{task.phase}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <SessionMoments session={session} />
        </div>
      </div>
    </div>
  );
}
