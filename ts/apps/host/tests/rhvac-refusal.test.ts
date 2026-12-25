import { statusForRhvacError } from "@pe/host-internal/rhvac-file";
import { LocalOpError } from "@pe/host-internal/local-error";
import { expect, test } from "vite-plus/test";
import { classifyRhvacError } from "../src/local/contributions.ts";

const reason =
  "REFUSED: room 2 'Tool not found' Glass [GlassOverhangProjection]: rows would lose values.";

test("A refused load report update is a bad request that carries the script's exact reason", () => {
  const error = classifyRhvacError(
    "sync",
    new LocalOpError(
      "rhvac.sync",
      `sync-rhvac.ps1 exited 2: BEFORE  rooms=2  tables=6\r\n${reason}\r\n`,
    ),
  );
  expect(error).toMatchObject({ op: "sync", code: "invalid", message: reason });
  expect(statusForRhvacError(error.code)).toBe(400);
});

test("Any other script failure stays a failure", () => {
  const error = classifyRhvacError(
    "sync",
    new LocalOpError("rhvac.sync", "sync-rhvac.ps1 exited 1: Room 2 was REFUSED: by nobody"),
  );
  expect(error.code).toBe("failed");
});
