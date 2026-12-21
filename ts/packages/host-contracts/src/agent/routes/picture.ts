import type { z } from "zod";
import type { Immutable } from "../route-types.ts";
import { picturePoseSchemas } from "../slots/picture.ts";

type Pose = typeof picturePoseSchemas;
export type PicturePage<_L extends string = string, _F extends string = string> = {
  [K in keyof Pose]: Immutable<z.output<Pose[K]>>;
} & {
  selected: string;
  issue: string;
};
