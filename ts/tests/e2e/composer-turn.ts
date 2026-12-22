export function composerTurn(): {
  state: "absent" | "working" | "settled" | "failed";
  detail: string;
} {
  const frame = document.querySelector<HTMLIFrameElement>("[data-t3-embed] iframe");
  const doc = frame?.contentDocument;
  const form = doc?.querySelector<HTMLFormElement>("form[data-chat-composer-form]");
  if (!doc || !form) return { state: "absent", detail: "" };
  if (form.querySelector('button[aria-label="Stop generation"], button[aria-label="Stopping"]'))
    return { state: "working", detail: "" };
  const alert = doc.querySelector('[role="alert"]');
  if (alert?.textContent?.trim()) return { state: "failed", detail: alert.textContent.trim() };
  return {
    state: form.querySelector('button[type="submit"]') ? "settled" : "absent",
    detail: "",
  };
}
