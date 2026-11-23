import { placesFileSchema, type ThreadTab } from "@pe/agent-contracts";
import { peClient } from "#/host/pe-client";
import { peReadings, shellReadings, type Readings } from "#/host/resource-stream";

/** Shared tabs are projected from Places. Focus still belongs to the browser window. */
export class Places {
  private state: { tabs: ThreadTab[]; ready: boolean; error: string | null } = {
    tabs: [],
    ready: false,
    error: null,
  };
  private listeners = new Set<() => void>();
  private stop?: () => void;
  private readonly shell;
  constructor(
    private client = peClient,
    stream: Readings = peReadings,
  ) {
    this.shell = shellReadings(stream);
  }
  read = () => this.state;
  private publish(next: typeof this.state) {
    this.state = next;
    for (const listener of this.listeners) listener();
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.stop ??= this.shell.subscribe((cut, fresh) => {
      const outcome = cut?.Places.outcome;
      if (outcome?.kind === "success") {
        const result = placesFileSchema.safeParse(outcome.value);
        if (result.success) {
          this.publish({ tabs: result.data.places, ready: fresh, error: null });
          return;
        }
      }
      this.publish({
        ...this.state,
        ready: false,
        error: outcome?.kind === "failure" ? outcome.error : null,
      });
    });
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      this.stop?.();
      this.stop = undefined;
      this.publish({ ...this.state, ready: false });
    };
  };
  save(tabs: ThreadTab[]) {
    const cut = this.shell.read();
    if (!cut || !this.state.ready) throw Error("Places are not available from the host yet.");
    void this.client
      .call("places.put", {
        body: { kind: "replace-tabs", reads: { Places: cut.Places.basis }, places: tabs },
      })
      .then((result) => {
        if (result.kind === "refused")
          this.publish({ ...this.state, error: `Places update refused (${result.reason}).` });
      })
      .catch((error: unknown) => {
        this.publish({ ...this.state, error: String(error) });
      });
  }
}
export const places = new Places();

type FocusStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export const readFocus = (storage: FocusStorage = sessionStorage): string | null => {
  try {
    return storage.getItem("pe.place.focus");
  } catch {
    return null;
  }
};
export function focus(id: string | null, storage: FocusStorage = sessionStorage) {
  try {
    if (id) storage.setItem("pe.place.focus", id);
    else storage.removeItem("pe.place.focus");
  } catch {
    /* The URL still owns this window's visible Place. */
  }
}
