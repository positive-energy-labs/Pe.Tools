// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vite-plus/test";
import { move } from "../src/components/lang/move";

const root = document.documentElement;
const original = Object.getOwnPropertyDescriptor(document, "startViewTransition");
afterEach(() => {
  if (original) Object.defineProperty(document, "startViewTransition", original);
  else Reflect.deleteProperty(document, "startViewTransition");
  delete root.dataset.move;
  delete root.dataset.moveWay;
});

test("a browser without transitions applies the move immediately", () => {
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: undefined,
  });
  const change = vi.fn();
  move("open", change);
  expect(change).toHaveBeenCalledOnce();
  expect(root.dataset.move).toBeUndefined();
});

test("a skipped animation leaves a newer move of the same kind in charge", async () => {
  const captures: Array<{ update: () => Promise<void>; finish: () => void }> = [];
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value(update: () => Promise<void>) {
      let finish = () => {};
      const promise = new Promise<void>((done) => {
        finish = done;
      });
      captures.push({ update, finish });
      return { ready: Promise.resolve(), finished: promise };
    },
  });
  const change = vi.fn();
  move("unfold", change, { way: "fore" });
  move("unfold", change, { way: "back" });
  const [first, second] = captures;
  if (!first || !second) throw Error("Both moves must reach the browser");
  await first.update();
  first.finish();
  await Promise.resolve();
  expect(root.dataset.move).toBe("unfold");
  expect(root.dataset.moveWay).toBe("back");
  await second.update();
  second.finish();
  await Promise.resolve();
  expect(root.dataset.move).toBeUndefined();
  expect(root.dataset.moveWay).toBeUndefined();
  expect(change).toHaveBeenCalledTimes(2);
});
