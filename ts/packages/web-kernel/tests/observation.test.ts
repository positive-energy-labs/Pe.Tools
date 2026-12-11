/**
 * The native observation fence comes from the displayed read's own `ranOn`, never from the document
 * list's opening of now: a matching opening acts, a missing or stale one refuses.
 */
import { documentKeySchema, ranOnSchema, type DocumentActTarget } from "@pe/host-contracts/agent";
import { expect, test, vi } from "vite-plus/test";
import { showInRevit } from "../src/revit/element-menu.tsx";
import { observationOf } from "../src/revit/observation.tsx";

// The root test lane bakes no web build stamp (`runtime.test.ts` does the same).
vi.mock("../src/host/build-stamp.ts", () => ({ webBuildStamp: { build: "test-web" } }));

const model = documentKeySchema.parse("model-a");
const other = documentKeySchema.parse("model-b");
const opening = (openId: string): DocumentActTarget => ({
  key: model,
  fence: { incarnationId: "revit-1", openId, keyEpoch: 0 },
});
// Both fixtures pass the wire contract, so a `ranOn` that drifts from it fails here.
const live = ranOnSchema.parse({ kind: "live", capturing: false });
/** A live read whose answer names the exact opening it ran on. */
const ranOn = (document: DocumentActTarget) => ranOnSchema.parse({ ...live, document });
/** The submission port: it records the admission, then the host is not there to answer. */
const port = () =>
  vi.fn(async (_admission: unknown): Promise<never> => {
    throw Error("no host in this test");
  });
const select = (scope: ReturnType<typeof observationOf>, submit = port()) =>
  showInRevit({ ids: [42], scope }, true, submit).then((result) => ({ result, submit }));

test("a read that ran on the displayed document's opening acts on exactly that opening", async () => {
  const scope = observationOf({ document: model, ranOn: ranOn(opening("open-1")) });
  expect(scope).toEqual({ document: model, source: "native", act: opening("open-1") });
  const { submit } = await select(scope);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]![0]).toMatchObject({
    key: "revit.context.show-elements",
    target: { kind: "document", ...opening("open-1") },
    input: { elementIds: [42], selectOnly: true },
  });
});

test("an old picture keeps its old fence after a reopen: it cannot borrow the newer opening", async () => {
  // The document was reopened as open-2; the displayed read still ran on open-1.
  const scope = observationOf({ document: model, ranOn: ranOn(opening("open-1")) });
  const { submit } = await select(scope);
  expect(submit.mock.calls[0]![0]).toMatchObject({ target: { fence: { openId: "open-1" } } });
});

test("a live read that names no opening observes its document and acts on nothing", async () => {
  const scope = observationOf({ document: model, ranOn: live });
  expect(scope).toEqual({ document: model, source: "native" });
  const { result, submit } = await select(scope);
  expect(result).toMatchObject({ kind: "refused", code: "stale-fence" });
  expect(submit).not.toHaveBeenCalled();
});

test("no read, or one being replaced, authorizes nothing", async () => {
  expect(observationOf({ document: model, ranOn: null })).toBeNull();
  expect(observationOf({ document: model, ranOn: undefined })).toBeNull();
  const stale = observationOf({ document: model, ranOn: ranOn(opening("open-1")), stale: true });
  expect(stale).toBeNull();
  const { result, submit } = await select(stale);
  expect(result).toMatchObject({ kind: "refused", code: "ObservationScopeMissing" });
  expect(submit).not.toHaveBeenCalled();
});

test("a read that ran on another document says nothing about the displayed one", () => {
  expect(observationOf({ document: other, ranOn: ranOn(opening("open-1")) })).toBeNull();
});

test("a fixture or a recording is never native", async () => {
  const fixture = observationOf({ document: null, ranOn: { kind: "fixture", name: "web" } });
  expect(fixture).toEqual({ document: null, source: "fixture" });
  const recording = observationOf({
    document: model,
    ranOn: { kind: "recording", at: null, build: "b", catalog: "c", coverage: [] },
  });
  expect(recording).toEqual({ document: model, source: "saved" });
  const { result, submit } = await select(recording);
  expect(result).toMatchObject({ kind: "refused", code: "SourceNotNative" });
  expect(submit).not.toHaveBeenCalled();
});
