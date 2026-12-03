import {
  applyPlaceIntent,
  documentFields,
  documentKeySchema,
  shellDomains,
  type DocumentKey,
  type Place,
  type PlaceAct,
  type ShellActResult,
  type ShellVector,
} from "@pe/agent-contracts";
import { basis } from "@pe/runtime/basis";
import type { Readings } from "#/host/resource-stream";

const demoDocument = documentKeySchema.parse("fixture:demo");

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
    const supplied = options.documents?.();
    let request = act;
    let named = "document" in act ? act.document : null;
    if (act.kind === "open-place" && "route" in act.destination) {
      const destination = act.destination;
      named = destination.document;
      // Demo tools need a document before they can save document-owned fields.
      if (!supplied && !named && documentFields(destination.route).length) {
        request = { ...act, destination: { ...destination, document: demoDocument } };
      }
    }
    const roster =
      supplied ?? (named && named !== demoDocument ? [demoDocument, named] : [demoDocument]);
    const result = applyPlaceIntent(places, request, [], roster);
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
