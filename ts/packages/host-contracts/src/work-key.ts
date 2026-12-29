import { z } from "zod";
import { productPathNames } from "./contracts/product.ts";
import { documentKeySchema, type DocumentKey } from "./document-key.ts";
import { packageIdSchema, packageMemberPathSchema } from "./package-path.ts";

export const workPathSchema = z.array(z.union([z.string(), z.number()]));

const workRouteSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^/:\s]+$/, "A Work route has no '/', ':' or whitespace");
const projectIdSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9_-])?$/,
    "A project id is lowercase, not ending in '.'",
  );
export type FileHome = "user" | "firm" | `project:${string}` | `pod:${string}`;
const fileHomeSchema: z.ZodType<FileHome, string> = z
  .string()
  .refine(
    (home): home is FileHome =>
      home === "user" ||
      home === "firm" ||
      (home.startsWith("project:") && projectIdSchema.safeParse(home.slice(8)).success) ||
      (home.startsWith("pod:") && packageIdSchema.safeParse(home.slice(4)).success),
    "Expected user, firm, project:<id> or pod:<package id>",
  );
export const HOME_SETTINGS_FILE = new RegExp(
  `^${productPathNames.homeSettingsDirectoryName}/([^/]+)\\.json$`,
);
export const fileAddressSchema = z
  .strictObject({
    home: fileHomeSchema,
    path: packageMemberPathSchema,
  })
  .refine(({ home, path }) => home.startsWith("pod:") || HOME_SETTINGS_FILE.test(path), {
    message: `A user, firm or project home's file Work is its ${productPathNames.homeSettingsDirectoryName}/<owner>.json`,
    path: ["path"],
  });
export type FileAddress = z.output<typeof fileAddressSchema>;

export const fileWorkRoute = (file: Pick<FileAddress, "home">): FileWorkRoute =>
  file.home.startsWith("pod:") ? "pods" : "settings";
const FILE_WORK_ROUTES = ["pods", "settings"] as const;
type FileWorkRoute = (typeof FILE_WORK_ROUTES)[number];
export const isFileWorkRoute = (route: string): route is FileWorkRoute =>
  (FILE_WORK_ROUTES as readonly string[]).includes(route);

export const workKeySchema = z
  .discriminatedUnion("binding", [
    z.strictObject({
      binding: z.literal("document"),
      route: workRouteSchema,
      target: documentKeySchema,
    }),
    z.strictObject({
      binding: z.literal("file"),
      route: z.enum(FILE_WORK_ROUTES),
      file: fileAddressSchema,
    }),
  ])
  .refine(
    (key) =>
      key.binding === "document"
        ? !isFileWorkRoute(key.route)
        : key.route === fileWorkRoute(key.file),
    {
      message: "A file's Work route follows from its home; a document's is never a file route",
      path: ["route"],
    },
  );
export type WorkKey = z.infer<typeof workKeySchema>;
type DocumentWorkKey = Extract<WorkKey, { binding: "document" }>;

export function bindWork(route: string, target: DocumentKey): DocumentWorkKey {
  if (isFileWorkRoute(route)) throw Error(`${route} Work binds a file, never a document`);
  return { binding: "document", route, target };
}
export const bindFile = (file: FileAddress): WorkKey => ({
  binding: "file",
  route: fileWorkRoute(file),
  file,
});

export function siblingWork(key: WorkKey, route: string): DocumentWorkKey {
  if (key.binding !== "document")
    throw Error(`${route} Work binds a document; ${workKey(key)} is a file's Work`);
  return bindWork(route, key.target);
}

const DOCUMENT_SEP = "/document:";
const FILE_PREFIX = "file:";

export function workKey(key: WorkKey): string {
  const valid = workKeySchema.parse(key);
  return valid.binding === "document"
    ? `${valid.route}${DOCUMENT_SEP}${valid.target}`
    : `${FILE_PREFIX}${valid.file.home}/${valid.file.path}`;
}

export function parseWorkKey(key: string): WorkKey | null {
  if (key.startsWith(FILE_PREFIX)) {
    const rest = key.slice(FILE_PREFIX.length);
    const cut = rest.indexOf("/");
    if (cut < 0) return null;
    const file = fileAddressSchema.safeParse({
      home: rest.slice(0, cut),
      path: rest.slice(cut + 1),
    });
    return file.success ? bindFile(file.data) : null;
  }
  const cut = key.indexOf("/");
  if (cut < 0 || !key.startsWith(DOCUMENT_SEP, cut)) return null;
  const parsed = workKeySchema.safeParse({
    binding: "document",
    route: key.slice(0, cut),
    target: key.slice(cut + DOCUMENT_SEP.length),
  });
  return parsed.success ? parsed.data : null;
}
