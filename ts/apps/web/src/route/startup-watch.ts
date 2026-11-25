import { HOST_READ_WAIT_S } from "./waits";

/** Runs from SSR HTML even when a static route import prevents React from hydrating. */
export const startupWatch = `(() => {
  let reason = '';
  let diagnostic;
  const failed = event => { reason = event.reason?.message || event.message || 'A page module failed to load.'; };
  window.addEventListener('error', failed, true);
  window.addEventListener('unhandledrejection', failed);
  const timer = setTimeout(() => {
    const root = document.querySelector('[data-startup]');
    if (!root) return;
    const slot = root.querySelector('[data-startup-diagnostic]');
    if (slot) {
      // Hydration must see the original SSR light DOM even after this timer fires.
      diagnostic = slot.shadowRoot || slot.attachShadow({mode: 'open'});
      const status = document.createElement('p');
      status.setAttribute('role', 'alert');
      status.textContent = 'The page can’t start. Reload to try again.';
      const retry = document.createElement('a');
      retry.href = location.href;
      retry.textContent = 'Reload page';
      diagnostic.replaceChildren(status, retry);
      if (reason) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Technical details';
        details.append(summary, reason);
        diagnostic.append(details);
      }
    }
  }, ${HOST_READ_WAIT_S * 1000});
  window.addEventListener('pe:hydrated', () => {
    clearTimeout(timer);
    diagnostic?.replaceChildren();
    window.removeEventListener('error', failed, true);
    window.removeEventListener('unhandledrejection', failed);
  }, {once: true});
})()`;
