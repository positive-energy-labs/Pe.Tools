export function registrations(
  source: string,
  contracts: readonly { key: string; member?: string; internal?: boolean }[],
) {
  const handlers = new Map<string, string>();
  for (const [, method, args] of source.matchAll(
    /\bmembers\s*\.\s*Add\s*\(\s*([\w.]+)\s*([^;]*?)\)\s*;/g,
  )) {
    if (handlers.has(method)) throw Error("Duplicate C# registration: " + method);
    handlers.set(method, args);
  }
  const writes = new Map<string, string[]>();
  for (const { member, key, internal = false } of contracts) {
    if (!member) continue;
    const method = member
      .split(".")
      .slice(-2)
      .join(".")
      .replace(/^RequestService\./, "settings.")
      .replace(/^ScriptingBridgeMessageHandler\./, "scripting.")
      .replace(/^CsMemberRegistry\./, "members.");
    const args = handlers.get(method);
    if (args === undefined || internal !== /\brequiresVia\s*:\s*true\b/.test(args))
      throw Error("Registration drift: " + member);
    handlers.delete(method);
    if (/\bwrites\s*:/.test(args))
      writes.set(
        key,
        Array.from(args.matchAll(/"([^"]+)"/g), ([, name]) => name),
      );
  }
  if (handlers.size)
    throw Error("C# registrations missing from members.json: " + [...handlers.keys()].join(", "));
  return writes;
}
