import { product } from "../product.ts";

type FanEdit = (typeof product.tool.work.editable)[number];
const rated: FanEdit = ["ratedEsp", "*"];
// @ts-expect-error Required ESP has no Fans Work cell.
const esp: FanEdit = ["esp", "*"];
void [rated, esp];

const written: import("../product.ts").FanWriteCell = "flows";
// @ts-expect-error Rated ESP is stated in Work and no command lands it.
const stays: import("../product.ts").FanWriteCell = "ratedEsp";
void [written, stays];
