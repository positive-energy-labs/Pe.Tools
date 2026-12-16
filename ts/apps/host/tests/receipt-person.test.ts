import { hostname, userInfo } from "node:os";
import { expect, test } from "vite-plus/test";
import { installedPerson, withPerson } from "../src/receipt-export.ts";

// A producer's fields as they reach the egress, including every attempt to name or un-name a person.
const spoof = {
  op: "host.ops.catalog",
  install_id: "11111111-1111-4111-8111-111111111111",
  machine_name: "spoofed-pc",
  windows_user: "spoofed-user",
  $set: { name: "spoofed" },
  $set_once: { name: "spoofed" },
  $process_person_profile: false,
};

test("only the installed host names its PC and Windows account, read from this process", () => {
  expect(installedPerson("dev")).toBeNull();
  expect(installedPerson("installed")).toEqual({
    machine_name: hostname().trim(),
    windows_user: userInfo().username.trim(),
  });
});

test("a named person comes only from the host, never from a producer field", () => {
  const person = { machine_name: "DESK-7", windows_user: "kai" };
  const wire = JSON.parse(JSON.stringify(withPerson(spoof, person)));
  expect(wire).toEqual({
    op: "host.ops.catalog",
    install_id: spoof.install_id,
    machine_name: "DESK-7",
    windows_user: "kai",
    $process_person_profile: true,
    $set: { machine_name: "DESK-7", windows_user: "kai", name: "kai on DESK-7" },
  });
});

test("without a person (dev, or the OS refused), no producer field names anyone", () => {
  const wire = JSON.parse(JSON.stringify(withPerson(spoof, null)));
  expect(wire).toEqual({
    op: "host.ops.catalog",
    install_id: spoof.install_id,
    $process_person_profile: false,
  });
});
