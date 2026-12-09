/** Minimal browser environment and URL helpers (retired Route-Kernel history queue deleted). */
export const browserAddress = () => new URL(window.location.href);
export const browserHasDocument = () => typeof document !== "undefined";
export const browserHasWindow = () => typeof window !== "undefined";

export const reloadSystemAddress = () => {
  window.location.reload();
};

export function replaceBrowserStartupAddress(href: string | URL) {
  window.history.replaceState(window.history.state, "", href);
}

export const followExternalAddress = (href: string) => {
  window.location.assign(href);
};

export function openSeparateWindow(href: string, ...features: [features?: string]) {
  const popup = window.open(href, "_blank", ...features);
  if (!popup) return false;
  popup.opener = null;
  return true;
}
