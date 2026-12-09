/**
 * DOM-only: cdp.ts evaluates this exact predicate in the page. The composer is T3's own, inside
 * Pe's same-origin embed frame (`[data-t3-embed] iframe`, ADR 0067 Contract 4); Pe reads it and
 * never styles or fills it. T3's hooks: the composer form, its Send (`type=submit`), its Stop
 * (`aria-label="Stop generation"`, "Stopping" while it lands) and its alerts.
 */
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
