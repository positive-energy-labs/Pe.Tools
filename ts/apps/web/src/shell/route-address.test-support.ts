import type { AdmittedAddressPort, PlaceInput } from "./typed-address";
import { patched, withView } from "./typed-address";
import type { AdmissionPort } from "./admission-port";
import { fixtureName } from "@pe/web-kernel/shell/fixture-name";
import { openerOf } from "@pe/agent-contracts";
import { registeredPlace } from "./places";

/** The opener a link names on `route`, its fields read by their declared codecs; throws if refused. */
export function openerAt(route: string, search: URLSearchParams) {
  const read = openerOf(route, search, registeredPlace(route));
  if (!read.ok) throw Error(read.error);
  return read.opener;
}
export function withTestHistory(
  port: AdmittedAddressPort = {
    read: () => new URLSearchParams(),
    patch() {},
    view() {},
    subscribe: () => () => {},
  },
): AdmittedAddressPort {
  return port;
}

export function testAddress(
  initial: Record<string, string> | URLSearchParams,
): AdmittedAddressPort {
  let search = new URLSearchParams(initial);
  const listeners = new Set<() => void>();
  const update = (next: URLSearchParams) => {
    search = next;
    listeners.forEach((listener) => listener());
  };
  return {
    read: () => new URLSearchParams(search),
    patch: (fields) => update(patched(search, fields)),
    view: (view) => update(withView(search, view)),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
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
    work: { address: null },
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
};
