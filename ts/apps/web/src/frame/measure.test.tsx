// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { act, cleanup, render } from "@testing-library/react";
import { pane, split } from "@pe/agent-contracts";
import { useFrameSolve } from "./pose";
import { useReportFloor } from "./measure";

afterEach(cleanup);

const tree = split(
  "t",
  { axis: "h", sized: "start", size: 400, rails: { start: { title: "a" }, end: { title: "b" } } },
  pane("a"),
  pane("b"),
);

function Reporter({ width }: { width: number }) {
  useReportFloor(width);
  return null;
}

// The adapter once passed `minimums: {}` whatever the content reported (DRIVER-J4-CONTENT-FLOOR).
test("a floor reported inside a leaf reaches the solve, and holds while the leaf is folded", async () => {
  const seen: (readonly string[])[] = [];
  function Frame({ width }: { width: number }) {
    const frame = useFrameSolve(tree, "test:measure");
    seen.push(frame.solution.folded);
    return <div ref={frame.host}>{frame.leaf("a", <Reporter width={width} />)}</div>;
  }
  // jsdom has no layout, so the frame solves at its declared 1440px extent.
  const view = render(<Frame width={100} />);
  expect(seen.at(-1)).toEqual([]);
  await act(async () => view.rerender(<Frame width={5000} />));
  expect(seen.at(-1)).toEqual(["a"]);
});
