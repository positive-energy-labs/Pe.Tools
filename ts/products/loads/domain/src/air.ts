export const altitudeFactor = (elevationFeet: number) => 1 - 0.0000308 * elevationFeet;

export const sensibleAirBtuh = (factor: number, cfm: number, differenceF: number) =>
  1.1 * factor * cfm * differenceF;

export const latentAirBtuh = (factor: number, cfm: number, grains: number) =>
  0.68 * factor * cfm * grains;
