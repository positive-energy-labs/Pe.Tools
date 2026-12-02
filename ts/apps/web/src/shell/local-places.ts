import {
  applyPlaceIntent,
  shellDomains,
  type DocumentKey,
  type Place,
  type PlaceAct,
  type ShellActResult,
  type ShellVector,
} from "@pe/agent-contracts";
import { basis } from "@pe/runtime/basis";
import type { Readings } from "#/host/resource-stream";

/**
 * A window's own Places, kept in memory and changed by the host's act rules (`applyPlaceIntent`).
 * A `?fixture=` window is isolated from the host (`fixtureName`), so its Places live here and
 * vanish with the window. Tests seed it like a host.
 */
export function localPlaces(options: { documents?: () => readonly DocumentKey[] } = {}) {
  const hostStart = crypto.randomUUID();
  let places: readonly Place[] = [];
  let sequence = 0;
  let threadIds: readonly string[] = [];
  const bases = (): ShellVector => ({
    Machine: basis(1, 0, 0),
    Inventory: basis(1, 0, 0),
    Places: basis(1, 0, sequence),
    Work: basis(1, 0, 0),
    Runs: basis(1, 0, 0),
    Threads: basis(1, 0, sequence),
  });
  const full = () => {
    const vector = bases();
    return {
      kind: "full",
      sequence,
      frames: shellDomains.map((domain) => ({
        domain,
        ...(domain === "Places" && { hostStart }),
        basis: vector[domain],
        vector,
        outcome: {
          kind: "success",
          value:
            domain === "Places"
              ? { places }
              : domain === "Threads"
                ? { directory: threadIds.map((id) => ({ id })) }
                : null,
        },
      })),
    };
  };
  const followers = new Set<Parameters<Readings["subscribe"]>[1]>();
  const emit = () =>
    followers.forEach((accept) => accept({ kind: "snapshot", key: "shell", value: full() }));
  const replace = (next: readonly Place[]) => {
    places = next;
    sequence++;
    emit();
  };
  const stream: Readings = {
    subscribe: (_request, accept) => {
      followers.add(accept);
      accept({ kind: "snapshot", key: "shell", value: full() });
      return () => {
        followers.delete(accept);
      };
    },
    dirty: () => {},
  };
  const sendPlace = async (act: PlaceAct): Promise<ShellActResult> => {
    // A fixture's documents are its own: with no roster given, the document an act names is open.
    const named = "document" in act && act.document ? [act.document] : [];
    const result = applyPlaceIntent(places, act, [], options.documents?.() ?? named);
    if (result.kind === "refused") return result;
    const { places: next, ...receipt } = result;
    if (next !== places) replace(next);
    return { ...receipt, bases: bases() };
  };
  return {
    hostStart,
    stream,
    sendPlace,
    read: () => places,
    seed: replace,
    seedThreads(ids: readonly string[]) {
      threadIds = ids;
      sequence++;
      emit();
    },
  };
}
