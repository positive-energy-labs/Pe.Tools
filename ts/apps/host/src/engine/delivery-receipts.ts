import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";

const limit = 256;
const Entry = Schema.Struct({
  id: Schema.String,
  digest: Schema.String,
  accepted: Schema.Boolean,
  run: Schema.optionalKey(Schema.String),
});
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Entry)));
type DeliveryReceipt = typeof Entry.Type;

export const missingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

// The host's per-chat admission owns the read/modify/publish sequence.
export const deliveryReceipts = (baseDir: string, chatKey: string) => {
  const path = join(baseDir, "delivery-receipts", chatKey + ".json");
  return {
    read: () =>
      Effect.tryPromise(async () => {
        const text = await readFile(path, "utf8").catch((error: unknown) => {
          if (missingFile(error)) return undefined;
          throw error;
        });
        return text === undefined ? [] : decode(text);
      }),
    write: (entries: readonly DeliveryReceipt[], id: string, entry?: DeliveryReceipt) =>
      Effect.tryPromise(async () => {
        const filtered = entries.filter((item) => item.id !== id);
        const updated = entry ? [...filtered, entry] : filtered;
        let skipResolved = updated.filter((item) => item.accepted).length - limit;
        const next = updated.filter((item) => {
          if (!item.accepted || skipResolved <= 0) return true;
          skipResolved--;
          return false;
        });
        await mkdir(dirname(path), { recursive: true });
        const temporary = path + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temporary, JSON.stringify(next), { flag: "wx", flush: true });
          await rename(temporary, path);
        } finally {
          await rm(temporary, { force: true });
        }
      }).pipe(Effect.uninterruptible),
  };
};
