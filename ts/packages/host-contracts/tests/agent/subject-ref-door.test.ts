import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { decode, subjectCode, uniqueIdSchema } from "../../src/agent/subject-ref.ts";

// A Pod bundles only what it imports; the barrel drags effect in, so the codec has its own door.
test("the SubjectRef codec has a zod-only subpath door a Pod can bundle", () => {
  const key = uniqueIdSchema.parse("abc-123");
  const code = subjectCode({ keyKind: "UniqueId", key });
  expect(decode(code)).toEqual({ ok: true, value: { keyKind: "UniqueId", key } });
  const runtimeImports = (file: string) =>
    [
      ...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(
        /^import (?!type).* from "([^"]+)";$/gm,
      ),
    ].map((match) => match[1]);
  expect(runtimeImports("../../src/agent/subject-ref.ts")).toEqual(["zod", "./document-key.ts"]);
  expect(runtimeImports("../../src/agent/document-key.ts")).toEqual(["zod"]);
});
