import { fenceKind, readAsync, updateFence, type StateDirectory } from "@pe/host-contracts/kinds";
import { Effect } from "effect";
import { z } from "zod";

const limit = 256;
const receiptSchema = z.object({
  id: z.string(),
  digest: z.string(),
  accepted: z.boolean(),
  run: z.string().optional(),
});
type DeliveryReceipt = z.infer<typeof receiptSchema>;
export const deliveryReceiptKind = fenceKind<DeliveryReceipt[], [key: string]>({
  schema: z.array(receiptSchema),
  place: () => "Chat delivery receipts",
  segments: (key) => ["delivery-receipts", key + ".json"],
});

export const missingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export function deliveryReceipts(root: StateDirectory, chatKey: string) {
  const file = deliveryReceiptKind.in(root, chatKey);
  return {
    read: () =>
      Effect.tryPromise(async () => {
        const record = await readAsync(file);
        if (record.kind === "unavailable") throw record.error;
        return record.kind === "missing" ? [] : record.value;
      }),
    write: (id: string, entry?: DeliveryReceipt) =>
      Effect.try(() =>
        updateFence(file, (record) => {
          if (record.kind === "unavailable") throw record.error;
          const current = record.kind === "ok" ? record.value : [];
          const retained = current.filter((item) => item.id !== id);
          const updated = entry ? [...retained, entry] : retained;
          let skipResolved = updated.filter((item) => item.accepted).length - limit;
          return updated.filter((item) => {
            if (!item.accepted || skipResolved <= 0) return true;
            skipResolved--;
            return false;
          });
        }),
      ).pipe(Effect.uninterruptible),
  };
}
