/** Snapshot the address without exposing the browser's writable Location object. */
export const browserAddress = () => new URL(window.location.href);

/** Host recovery and other system reloads preserve the current URL. */
export const reloadSystemAddress = () => window.location.reload();
