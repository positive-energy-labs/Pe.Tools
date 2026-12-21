import type { DuctSystemColours, DuctsRouteDocument } from "@pe/ducts-contract/system-work";

export const FIRM_COLOURS: Readonly<DuctSystemColours> = Object.freeze({
  supply: "#0569a5",
  return: "#02bba4",
  exhaust: "#fea665",
  fresh: "#1cbcd5",
  unknown: "#808080",
});

export const coloursOf = (
  doc: Pick<DuctsRouteDocument, "systemColours"> | null,
): Readonly<DuctSystemColours> => doc?.systemColours?.edit?.value ?? FIRM_COLOURS;
