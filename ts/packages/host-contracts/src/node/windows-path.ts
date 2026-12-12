import { posix, win32 } from "node:path";

export const windowsPath = win32;
export const filesystemPath = process.platform === "win32" ? windowsPath : posix;

/** Product paths may name a Windows drive or share even when read from a Linux checkout. */
export const productPath = (path: string) =>
  /^(?:[a-z]:|\\|\/\/)/i.test(path) ? windowsPath : filesystemPath;
