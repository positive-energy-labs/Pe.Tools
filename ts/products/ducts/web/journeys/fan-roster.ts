const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const fanRosterLabel = (label: string) => new RegExp(`^${escape(label)}(?!\\d)`);

export const fanRosterRow = (mark: string, port: number) =>
  new RegExp(`^${escape(mark)}(?: · .*)? / port ${port}(?!\\d)`);
