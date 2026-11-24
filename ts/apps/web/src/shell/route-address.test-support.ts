import type { AdmittedAddressPort, PlaceInput } from "./typed-address";
import type { AdmissionPort } from "./admission-port";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
export function withTestHistory(
  port: Omit<AdmittedAddressPort, "historyEntry"> = {
    read: () => new URLSearchParams(),
    write() {},
    subscribe: () => () => {},
  },
): AdmittedAddressPort {
  let token = crypto.randomUUID();
  let position = 0;
  return {
    ...port,
    historyEntry: () => ({ token, position }),
    write(...args) {
      if (args[1] === "push") {
        token = crypto.randomUUID();
        position++;
      }
      port.write(...args);
    },
  };
}

export function testAddress(initial: Record<string, string>): AdmittedAddressPort {
  let search = new URLSearchParams(initial);
  return withTestHistory({
    read: () => new URLSearchParams(search),
    write(next) {
      search = new URLSearchParams(next);
    },
    subscribe: () => () => {},
  });
}

export function placeInput(
  address: AdmittedAddressPort,
  overrides: Partial<PlaceInput> = {},
): PlaceInput {
  const target = overrides.target === undefined ? { kind: "host" as const } : overrides.target;
  return {
    address,
    fixture: fixtureName(Object.fromEntries(address.read())),
    target,
    work: { address: null, open: target?.kind === "document" ? target.ref : null },
    custody: { current: () => true },
    admission: testAdmission,
    ...overrides,
  };
}

/** Stand-in for the shell when a mount test exercises the route gate in isolation. */
export const testAdmission: AdmissionPort = {
  entry: () => "test-place",
  current: () => true,
  capture: () => () => true,
  place: () => "test-place",
  work: (document) => ({ place: "test-place", document }),
  projectPin: (_entry, raw) => raw,
  arrive: () => undefined,
  fit: () => undefined,
};
