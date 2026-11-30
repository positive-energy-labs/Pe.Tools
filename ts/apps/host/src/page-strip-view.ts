import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { documentActTargetSchema } from "@pe/agent-contracts";
import { z } from "zod";

export const stripViewHeader = "x-pe-strip-view";
export const stripViewQuery = "peStripView";
const stripViewSchema = z.strictObject({
  page: z.string(),
  session: z.string().min(1),
  opening: documentActTargetSchema,
  pointer: z.string().nullable(),
  strip: z.literal(true),
});
export type StripView = z.infer<typeof stripViewSchema>;

/** The host mints read context for one Page and one open lifetime. */
export function stripViewProofs() {
  const secret = randomBytes(32);
  const sign = (payload: string) =>
    createHmac("sha256", secret).update(payload).digest("base64url");
  return {
    issue(view: StripView) {
      const payload = Buffer.from(JSON.stringify(view)).toString("base64url");
      return `${payload}.${sign(payload)}`;
    },
    read(proof: string) {
      const [payload, mac, extra] = proof.split(".", 3);
      if (!payload || !mac || extra !== undefined) return;
      const expected = Buffer.from(sign(payload));
      const supplied = Buffer.from(mac);
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return;
      return stripViewSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString()))
        .data;
    },
  };
}
