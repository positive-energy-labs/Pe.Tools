import { z } from "zod";

export const INVALID: unique symbol = Symbol("invalid");

export interface Codec<T> {
  encode(value: T): string;
  decode(text: string): T | typeof INVALID;
}

type ScrollViewport = { kind: "scroll"; top: number; left: number };
export type PlaneViewport = { kind: "plane"; scale: number; tx: number; ty: number };
export type OrbitViewport = {
  kind: "orbit";
  projection?: "perspective" | "parallel";
  yaw: number;
  elev: number;
  zoom: number;
  pivot: [number, number, number];
};
type Viewport = ScrollViewport | PlaneViewport | OrbitViewport;

const num = (n: number) => String(Number(n.toFixed(3)) || 0);
const NUMBER = /^-?\d+(\.\d+)?$/;
const nums = (text: string, count: number): number[] | null => {
  const parts = text.split(",");
  return parts.length === count && parts.every((part) => NUMBER.test(part))
    ? parts.map(Number)
    : null;
};

export const viewportCodec = {
  encode(v: Viewport): string {
    if (v.kind === "scroll") return `scroll:${[v.top, v.left].map(num).join(",")}`;
    if (v.kind === "plane") return `plane:${[v.scale, v.tx, v.ty].map(num).join(",")}`;
    return `orbit:${v.projection ?? "perspective"}:${[v.yaw, v.elev, v.zoom].map(num).join(",")}@${v.pivot.map(num).join(",")}`;
  },
  decode(s: string): Viewport | null {
    const colon = s.indexOf(":");
    if (colon < 0) return null;
    const kind = s.slice(0, colon);
    const body = s.slice(colon + 1);
    if (kind === "scroll") {
      const n = nums(body, 2);
      return n ? { kind, top: n[0]!, left: n[1]! } : null;
    }
    if (kind === "plane") {
      const n = nums(body, 3);
      return n ? { kind, scale: n[0]!, tx: n[1]!, ty: n[2]! } : null;
    }
    if (kind === "orbit") {
      const parts = body.split(":");
      const projection = parts.length === 1 ? "perspective" : parts[0];
      if (parts.length > 2 || (projection !== "perspective" && projection !== "parallel"))
        return null;
      const pose = parts.at(-1)!;
      const [camera = "", pivot = "", ...rest] = pose.split("@");
      const c = nums(camera, 3);
      const p = nums(pivot, 3);
      return c && p && !rest.length
        ? { kind, projection, yaw: c[0]!, elev: c[1]!, zoom: c[2]!, pivot: [p[0]!, p[1]!, p[2]!] }
        : null;
    }
    return null;
  },
};

const finite = z.number().finite();
const planeViewportSchema = z.object({
  kind: z.literal("plane"),
  scale: finite,
  tx: finite,
  ty: finite,
});
export const orbitViewportSchema = z.object({
  kind: z.literal("orbit"),
  projection: z.enum(["perspective", "parallel"]).optional(),
  yaw: finite,
  elev: finite,
  zoom: finite,
  pivot: z.tuple([finite, finite, finite]),
});
export const viewportSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("scroll"), top: finite, left: finite }),
  planeViewportSchema,
  orbitViewportSchema,
]);

export const viewportKey = <V extends z.ZodType<Viewport>>(kind: V) =>
  kind.nullable().default(null);

const ISO_ELEV = Number(((Math.atan(Math.SQRT1_2) * 180) / Math.PI).toFixed(3));
export const orbitLooks = {
  plan: { elev: 90 },
  iso: { elev: ISO_ELEV },
  north: { yaw: 90, elev: 0 },
  south: { yaw: -90, elev: 0 },
  east: { yaw: 0, elev: 0 },
  west: { yaw: 180, elev: 0 },
} as const satisfies Record<
  string,
  Pick<OrbitViewport, "elev"> & Partial<Pick<OrbitViewport, "yaw">>
>;
export type OrbitLook = keyof typeof orbitLooks;

export const toggleLayer = <L extends readonly string[]>(
  layers: L,
  on: readonly L[number][],
  layer: L[number],
): L[number][] => layers.filter((item) => (item === layer) !== on.includes(item));
