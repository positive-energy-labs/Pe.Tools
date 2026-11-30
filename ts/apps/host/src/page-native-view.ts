import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { documentActTargetSchema, SETTING_TIERS } from "@pe/agent-contracts";
import { z } from "zod";

export const nativeViewHeader = "x-pe-native-view";
export const nativeViewQuery = "peNativeView";
const strip = { surface: z.literal("revit-strip"), tier: z.enum(SETTING_TIERS) };
const pane = { surface: z.literal("revit-pane") };
const claimSchema = z.discriminatedUnion("surface", [
  z.strictObject({ ...strip, origin: z.string() }),
  z.strictObject({ ...pane, origin: z.string() }),
]);
export function nativeViewClaim(value: string | null | undefined) {
  if (!value?.startsWith("{")) return;
  try {
    return claimSchema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}
const viewFields = {
  page: z.string(),
  source: z.string(),
  session: z.string().min(1),
  opening: documentActTargetSchema.nullable(),
  pointer: z.string().nullable(),
};
const stripView = z.strictObject({ ...strip, ...viewFields });
const paneView = z.strictObject({ ...pane, ...viewFields });
const nativeViewSchema = z.discriminatedUnion("surface", [
  stripView,
  paneView.extend({ mount: z.string() }),
]);
export type NativePageView = z.infer<typeof stripView> | z.infer<typeof paneView>;

/** The host mints read context for one native Page source and one exact opening. */
export function nativeViewProofs() {
  const secret = randomBytes(32);
  const sign = (payload: string) =>
    createHmac("sha256", secret).update(payload).digest("base64url");
  return {
    issue(view: NativePageView) {
      const stamped =
        view.surface === "revit-pane" ? { ...view, mount: randomBytes(16).toString("hex") } : view;
      const payload = Buffer.from(JSON.stringify(stamped)).toString("base64url");
      return `${payload}.${sign(payload)}`;
    },
    read(proof: string) {
      const [payload, mac, extra] = proof.split(".", 3);
      if (!payload || !mac || extra !== undefined) return;
      const expected = Buffer.from(sign(payload));
      const supplied = Buffer.from(mac);
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return;
      return nativeViewSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString()))
        .data;
    },
  };
}
