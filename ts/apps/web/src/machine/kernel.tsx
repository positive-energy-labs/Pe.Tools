import { direct, mountTypedRoute, type TypedMount } from "../shell/typed-mount";
import { currentFixture } from "@pe/web-kernel/shell/fixture-name";
import { patched, withView } from "../shell/typed-address";
import { leasedRoute } from "../shell/builtin-contributions";
import { activeRouteLease, attachLeaseChild } from "../shell/contributions";
import { useOpenTypedOwner, type OpenSource } from "./typed-owner";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { OpenOwnerContext } from "./context";
/** The machine controls lease the host reads and verbs with private Page pose. */
export function OpenControls({ children }: { children: ReactNode }) {
  const [mount, setMount] = useState<TypedMount | null>(null);
  useEffect(() => {
    const key = "machine-controls";
    const machine = leasedRoute(key);
    if (!machine) return;
    let active = true;
    const listeners = new Set<() => void>();
    let search = new URLSearchParams();
    const put = (value: URLSearchParams) => {
      search = value;
      listeners.forEach((f) => f());
    };
    const mounted = mountTypedRoute(
      machine.module,
      {
        address: {
          read: () => new URLSearchParams(search),
          patch: (fields) => put(patched(search, fields)),
          view: (value) => put(withView(search, value)),
          subscribe: (listener) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
          },
        },
        fixture: currentFixture(),
        target: { kind: "host" },
        admission: null,
        work: { address: null },
        custody: { current: () => active },
      },
      machine.fingerprint,
    );
    setMount(mounted);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      active = false;
      mounted.dispose();
    };
    // Collapse with the machine owner's lease: subscribing disposes the mount
    // the moment the lease leaves active, and the lease child attach makes
    // retire itself run the disposal on the same axis.
    const lease = activeRouteLease(key);
    const detach = attachLeaseChild(key, "controls", dispose);
    const unsubscribe = lease?.subscribe(() => {
      if (lease.state() !== "active") {
        dispose();
        setMount(null);
      }
    });
    return () => {
      unsubscribe?.();
      detach?.();
      dispose();
    };
  }, []);
  return mount ? <Controls mount={mount}>{children}</Controls> : null;
}
function Controls({ mount, children }: { mount: TypedMount; children: ReactNode }) {
  useSyncExternalStore(mount.subscribe, mount.revision, mount.revision);
  // The companion controls draw no pane: they read the mount, so the app's children stay drawn while the
  // machine reading is value-less (a pane's `draw` would hand them the shell's one line instead).
  return (
    <ControlOwner
      ctx={{ value: mount.value(), verb: (id) => direct(mount.verb(id)), page: mount.page }}
    >
      {children}
    </ControlOwner>
  );
}
function ControlOwner({ ctx, children }: { ctx: OpenSource; children: ReactNode }) {
  const owner = useOpenTypedOwner(ctx);
  return <OpenOwnerContext value={owner}>{children}</OpenOwnerContext>;
}
