import { spawn } from "node:child_process";
import { once } from "node:events";
import { logChildStreamErrors } from "@pe/host-internal/host-child";
import { expect, test, vi } from "vite-plus/test";

test("child pipe failures are named and contained through the child lifetime", async () => {
  const child = logChildStreamErrors("fixture child", spawn(process.execPath, ["-e", ""]));
  const closed = once(child, "close");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const [fd, stream] of child.stdio.entries()) {
      if (!stream) continue;
      expect(stream.listenerCount("error")).toBe(1);
      stream.emit("error", Error("fixture pipe failed"));
      expect(warn).toHaveBeenCalledWith("Child process stream failed", {
        child: "fixture child",
        fd,
        error: "fixture pipe failed",
      });
    }
    expect(await closed).toEqual([0, null]);
  } finally {
    warn.mockRestore();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
});
