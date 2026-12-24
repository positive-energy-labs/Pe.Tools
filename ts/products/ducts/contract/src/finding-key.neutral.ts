type Keyed = { readonly uniqueId: string };

export const endOf = (element: Keyed, connector?: number | null) =>
  connector == null ? element.uniqueId : `${element.uniqueId}:${connector}`;

export const subjectKey = (kind: string, element: Keyed, connector?: number | null) =>
  `${kind}:${endOf(element, connector)}`;

export const pairKey = (kind: string, a: string, b: string) =>
  `${kind}:${a < b ? `${a}|${b}` : `${b}|${a}`}`;

export function subjectsOf(kind: string, key: string) {
  if (!key.startsWith(`${kind}:`)) return [];
  return key
    .slice(kind.length + 1)
    .split("|")
    .map((end) => {
      const [uniqueId = "", index] = end.split(":");
      return { uniqueId, connector: index === undefined ? null : Number(index) };
    });
}

export const encounterKey = (at: Keyed & { connector: number }) =>
  subjectKey("encounter", at, at.connector);
