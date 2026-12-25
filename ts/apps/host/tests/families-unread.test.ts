import { expect, onTestFinished, test } from "vite-plus/test";
import { bootFamilies, isOpen, problem } from "./families-unread-world.ts";

test("A family read names each family Revit could not read, counts them, and says nothing after a clean read", async () => {
  const issues = new Map([["Supply Diffuser", [isOpen("Supply Diffuser")]]]);
  const world = await bootFamilies({
    names: ["Supply Diffuser", "Return Grille", "Exhaust Grille", "Slot Diffuser", "Fixed Panel"],
    issues,
  });
  onTestFinished(() => world.close());

  await world.read();
  await expect.poll(world.outcomes).toEqual([
    {
      id: "families-unread",
      kind: "error",
      message:
        "1 family was not fully read: Supply Diffuser ('Supply Diffuser' is open in Revit. Close it there, or release it if Pe holds a temporary copy, then try again.)",
    },
  ]);

  issues.set("Return Grille", [
    problem("FamilyParameterSnapshotReadFailed", "Could not read 'Width'."),
    problem("FamilyParameterSnapshotReadFailed", "Could not read 'Height'."),
    problem("FamilyParameterSnapshotReadFailed", "Could not read 'Neck'."),
  ]);
  issues.set("Exhaust Grille", [
    problem("FamilyEditError", "EditFamily for 'Exhaust Grille': Can't keep elements joined."),
  ]);
  issues.set("Slot Diffuser", [
    { code: "FamilyEditWarning", severity: "Warning", message: "A constraint may be unstable." },
  ]);
  issues.set("Fixed Panel", [
    problem("FamilyNotEditable", "Could not extract family document truth for 'Fixed Panel'."),
  ]);
  await world.read();
  await expect
    .poll(world.outcomes)
    .toEqual([
      expect.objectContaining({ message: expect.stringMatching(/^3 families were not fully /) }),
    ]);
  const [line] = await world.outcomes();
  expect(line!.message).toContain("Supply Diffuser ('Supply Diffuser' is open in Revit.");
  expect(line!.message).toContain("Return Grille (Could not read 'Width'. Plus 2 more.)");
  expect(line!.message).toContain("Exhaust Grille (EditFamily for 'Exhaust Grille': Can't keep");
  expect(line!.message).not.toMatch(/Slot Diffuser|Fixed Panel/);

  issues.clear();
  await world.read();
  await expect.poll(world.outcomes).toEqual([]);
}, 60_000);
