import { expect, test } from "vite-plus/test";
import { z } from "zod";
import { decodeField, encodeField } from "@pe/web-kernel/route/field-codec";

test("a URL field reads only its own spelling, else its default, without throwing", () => {
  const stage = { schema: z.enum(["audit", "apply"]), initial: "apply" };
  expect(decodeField(stage, "audit")).toBe("audit");
  // A quoted enum is a second spelling: it does not read.
  expect(decodeField(stage, '"audit"')).toBe("apply");
  expect(decodeField(stage, "unknown")).toBe("apply");
  expect(encodeField(stage, "audit")).toBe("audit");
  const count = { schema: z.number(), initial: 0 };
  expect(decodeField(count, "15")).toBe(15);
  expect(decodeField(count, '"15"')).toBe(0);
  const search = { schema: z.object({ keywords: z.string() }), initial: { keywords: "" } };
  expect(decodeField(search, "")).toEqual(search.initial);
  expect(decodeField(search, '{"keywords":"Chadds"}')).toEqual({ keywords: "Chadds" });
  expect(decodeField(search, '{"keywords":')).toEqual(search.initial);
});
