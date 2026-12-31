import { toGrids, type Grids } from "./loss-grid.ts";

const DIAMETERS = [3, 4, 5, 6, 7, 8, 9, 10];
const GORED = [3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 60];
const ANGLES = [10, 15, 20, 30, 45, 60, 90, 120, 150, 180];
const AREA_CHANGES = [0.1, 0.17, 0.25, 0.5, 1, 2, 4, 10, 16];
const RATIOS = [0.01, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

const title = (id: string) => `${id}  made-up test values`;
const byDiameter = (id: string, x: number[], scale: number) => ({
  Co: { title: title(id), xLabel: "D", x, grid: x.map((d) => scale / d) },
});
const byAngle = (id: string) => ({
  Co: {
    title: title(id),
    xLabel: "Theta",
    x: ANGLES,
    yLabel: "Ao/A1",
    y: AREA_CHANGES,
    grid: AREA_CHANGES.map((area) => ANGLES.map((angle) => angle / 500 + area / 100)),
  },
});
const flow = (id: string, res: string, extra: string = "") => {
  const leg = res.replace("C", "").replace(/#.*/, "");
  return { title: title(id) + extra, xLabel: `Q${leg}/Qc`, x: RATIOS };
};
const branch = (area: number, ratio: number) => 0.2 + (area / ratio) ** 2 / 4;
const byRatio = (id: string, res: string, y = RATIOS) => ({
  ...flow(id, res),
  yLabel: `A${res.slice(1)}/Ac`,
  y,
  grid: y.map((area) => RATIOS.map((ratio) => branch(area, ratio))),
});
const joining = (area: number, straight: number, ratio: number) =>
  0.5 + 0.3 * area + 0.2 * straight - (area * straight * 0.02) / ratio ** 2;
const bySlice = (
  id: string,
  res: string,
  y: number[],
  z: number[],
  stated: (y: number, z: number) => boolean,
  labels = { y: "Ab/Ac", z: "As/Ac" },
) => ({
  ...flow(id, res),
  yLabel: labels.y,
  y,
  zLabel: labels.z,
  z,
  grid: z.map((outer) =>
    y.map((inner) =>
      stated(inner, outer) ? RATIOS.map((ratio) => joining(inner, outer, ratio)) : null,
    ),
  ),
});
const atOneGeometry = (id: string, res: string) => ({
  ...flow(id, res),
  grid: RATIOS.map((ratio) => joining(0.5, 1, ratio)),
});

const wye = (res: string) =>
  bySlice("ER5-1", res, [0.25, 0.5, 1], [0.5, 0.75, 1], (y, z) => y + z >= 1);
const tee = (res: string) => bySlice("ED5-3", res, RATIOS, RATIOS, () => true);
const bullhead = (res: string) =>
  bySlice("ED5-4", res, RATIOS, RATIOS, (y, z) => y <= z, { y: "Ab2/Ac", z: "Ab1/Ac" });

export const grids: Grids = toGrids({
  tables: {
    "CR3-1": {
      K: {
        title: title("CR3-1"),
        xLabel: "Theta",
        x: [0, 30, 45, 60, 90, 180],
        grid: [0, 0.2, 0.4, 0.7, 1, 1.8],
      },
    },
    "CD3-1": byDiameter("CD3-1", DIAMETERS, 1),
    "CD3-2": byDiameter("CD3-2", DIAMETERS, 2),
    "CD3-3": byDiameter("CD3-3", DIAMETERS, 0.6),
    "CD3-4": byDiameter("CD3-4", DIAMETERS, 0.8),
    "CD3-21": byDiameter("CD3-21", GORED, 3),
    "SD4-2": byAngle("SD4-2"),
    "SR4-3": byAngle("SR4-3"),
    "SD5-9": { Cb: byRatio("SD5-9", "Cb"), Cs: byRatio("SD5-9", "Cs") },
    "SD5-18": { Cb1: byRatio("SD5-18", "Cb1") },
    "ER5-1": { Cb: wye("Cb"), Cs: wye("Cs") },
    "ER5-2": { Cb: atOneGeometry("ER5-2", "Cb"), Cs: atOneGeometry("ER5-2", "Cs") },
    "ER5-3": { Cb: atOneGeometry("ER5-3", "Cb"), Cs: atOneGeometry("ER5-3", "Cs") },
    "ER5-5": { Cb1: byRatio("ER5-5", "Cb1", [0.25, 0.5, 0.75, 1]) },
    "ED5-3": { Cb: tee("Cb"), Cs: tee("Cs"), "Cb#2": tee("Cb#2"), "Cs#2": tee("Cs#2") },
    "ED5-4": { Cb1: bullhead("Cb1"), Cb2: bullhead("Cb2") },
  },
});
