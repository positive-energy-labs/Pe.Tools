import { useLayoutEffect, useRef } from "react";

export function useChatColumn() {
  const columnRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const column = columnRef.current;
    const composer = composerRef.current;
    if (!column || !composer) return;
    const measure = () => {
      if (composer.offsetHeight > 0)
        column.style.setProperty("--chat-composer-height", `${composer.offsetHeight}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(composer);
    measure();
    return () => observer.disconnect();
  }, []);
  return { columnRef, composerRef };
}
