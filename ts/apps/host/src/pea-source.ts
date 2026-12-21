import { createReadStream } from "node:fs";

const WORKSHARING = Buffer.from("Worksharing: ", "utf16le");
const NOT_ENABLED = Buffer.from("Not enabled", "utf16le");

export async function worksharingHint(path: string): Promise<boolean | null> {
  const wanted = WORKSHARING.length + NOT_ENABLED.length;
  let carry = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { highWaterMark: 4 << 20 })) {
    const buffer = Buffer.concat([carry, chunk as Buffer]);
    const at = buffer.indexOf(WORKSHARING);
    if (at >= 0) {
      if (buffer.length < at + wanted) {
        carry = buffer.subarray(at);
        continue;
      }
      return !buffer.subarray(at + WORKSHARING.length, at + wanted).equals(NOT_ENABLED);
    }
    carry = buffer.subarray(Math.max(0, buffer.length - wanted + 1));
  }
  const at = carry.indexOf(WORKSHARING);
  if (at < 0 || at + WORKSHARING.length >= carry.length) return null;
  const value = carry.subarray(at + WORKSHARING.length);
  return !NOT_ENABLED.subarray(0, value.length).equals(value);
}
