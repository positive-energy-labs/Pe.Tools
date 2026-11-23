import { expectTypeOf, test } from "vite-plus/test";
import type { FrameHandle, RootHandle, RouteHandle, ShellSlot, VersionedFrameView } from "./kernel";

test("the shell exposes three separate capabilities and four slot declarations", () => {
  expectTypeOf<keyof FrameHandle>()
    .extract<"attach" | "offer" | "publish" | "replacePlaces">()
    .toBeNever();
  expectTypeOf<keyof RouteHandle>()
    .extract<"attach" | "dispatch" | "focus" | "offer">()
    .toBeNever();
  expectTypeOf<keyof RootHandle>().extract<"dispatch" | "undo" | "work">().toBeNever();
  expectTypeOf<ShellSlot["kind"]>().toEqualTypeOf<"pane-body" | "picture" | "sheet" | "overlay">();
  expectTypeOf<{ version: number }>().not.toExtend<VersionedFrameView>();
});
