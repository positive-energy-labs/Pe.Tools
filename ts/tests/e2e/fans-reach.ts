import { writeFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { ductSlotRequest } from "../../products/ducts/contract/src/system-work.ts";
import { followAcceptedJoins, mergeFar } from "../../products/ducts/domain/src/calc/joins.ts";
import {
  JOIN_KEY,
  LOSS_RULES,
  buildCalc,
  encounterRulings,
  peerTarget,
  resolveCriteria,
  resolveInputs,
  rosterInputs,
  suggestRoster,
  toCapture,
  toGrids,
  type Calc,
  type Capture,
  type DuctSnapshot,
  type WorkLayer,
} from "../../products/ducts/domain/src/standalone.ts";
import { firmLayer, terminalFlowSlot } from "../../products/ducts/host/src/ducts-inputs.ts";

type Settings = Parameters<typeof terminalFlowSlot>[0];
export type Port = { mark: string | null; unitId: number; portIndex: number };
export type Ask = {
  slots: Record<string, string>;
  selector: { kind: string; unitId?: number; candidateBoxIn?: number };
};
export type Reading = { body: DuctSnapshot; seconds: number };
export type World = {
  ports: readonly Port[];
  tables: Parameters<typeof toGrids>[0];
  read: (ask: Ask) => Promise<Reading>;
};
const PRODUCT_ROUNDS = 4;
const MOST_ROUNDS = 40;
const MOST_READS = 200;

const outsideOf = (calc: Calc, snapshot: DuctSnapshot) => {
  const elements = new Map([...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e]));
  return [...calc.blockers, ...calc.assumed.blockers].flatMap((b) => {
    if (b.kind !== "open-end") return [];
    const port = elements.get(b.elementId)?.connectors.find((c) => c.index === b.connector);
    const id =
      (port && peerTarget(port)?.elementId) ??
      Number(/measured partner #(\d+):/.exec(b.detail)?.[1] ?? Number.NaN);
    return Number.isInteger(id) && !elements.has(id) ? [id] : [];
  });
};

export async function measure(
  world: World,
  { accept, rounds, settings }: { accept: boolean; rounds: number; settings: Settings },
) {
  const assumptions: Record<string, NonNullable<WorkLayer["assumptions"]>[string]> = {};
  const work: WorkLayer = { assumptions };
  const firm = firmLayer({ refused: "no-shared-root" }, []);
  const candidateBoxIn = resolveCriteria(work, firm).healBoxIn.value;
  const kept = new Map<string, Promise<Reading>>();
  const read = (ask: Ask) => {
    const key = JSON.stringify(ask);
    return kept.get(key) ?? kept.set(key, world.read(ask)).get(key)!;
  };
  const roster = await read({ slots: ductSlotRequest(settings), selector: { kind: "roster" } });
  const flow = terminalFlowSlot(settings, roster.body);
  const from = (unitId: number) =>
    read({ slots: flow.slots, selector: { kind: "from", unitId, candidateBoxIn } });
  const grids = toGrids(world.tables);
  const inputsOf = (snapshot: Capture<DuctSnapshot>) =>
    resolveInputs({ terminalFlow: flow.terminalFlow, snapshot, work, firm });
  const widened = new Map<string, Map<number, number>>();

  const price = async (port: Port, at: string) => {
    const used = new Map<number, object>();
    const outside = widened.get(at) ?? widened.set(at, new Map()).get(at)!;
    const near = async (unitId: number) => {
      const reading = await from(unitId);
      const { walk, document } = reading.body;
      used.set(unitId, {
        id: unitId,
        why: unitId === port.unitId ? "fan" : outside.has(unitId) ? "outside" : "join",
        round: outside.get(unitId) ?? 0,
        seconds: reading.seconds,
        walkMs: walk?.elapsedMs,
        documentMs: document.elapsedMs,
        elementsReached: walk?.elementsReached,
        openEnds: walk?.openEnds,
        truncated: walk?.truncated,
      });
      return reading.body;
    };
    let first = await near(port.unitId);
    const readElements = first.nodes.length + first.segments.length;
    for (const id of outside.keys()) first = mergeFar(first, await near(id));
    for (let round = Math.max(0, ...outside.values()) + 1; ; round += 1) {
      const snapshot = await followAcceptedJoins(first, (s) => inputsOf(s).rulings.joins, near);
      const inputs = inputsOf(snapshot);
      const seen = suggestRoster(snapshot, [], rosterInputs(inputs));
      const calc = buildCalc({
        terminalFlowNote: flow.terminalFlowNote,
        snapshot,
        grids,
        inputs,
        roster: [...seen.fans, ...seen.suggestions],
        fan: { unitId: port.unitId, portIndex: port.portIndex },
        encounterRulings: encounterRulings({ work }),
      });
      const next = rounds
        ? [...new Set(outsideOf(calc, snapshot))].filter((id) => !outside.has(id))
        : [];
      if (!next.length || round > rounds || outside.size >= MOST_READS) {
        return {
          calc,
          snapshot,
          reads: {
            elementsBefore: readElements,
            elementsAfter: snapshot.nodes.length + snapshot.segments.length,
            stoppedAtLimit: next.length > 0,
            each: [...used.values()],
          },
        };
      }
      for (const id of next) {
        const reached = [...first.nodes, ...first.segments].find((e) => e.id === id);
        if (reached && (reached.reason ?? "walked") === "walked") continue;
        outside.set(id, round);
        first = mergeFar(first, await near(id));
      }
    }
  };

  for (let round = 1; ; round += 1) {
    const rows = [];
    const before = Object.keys(assumptions).length;
    for (const port of world.ports) {
      const at = `${port.unitId}:${port.portIndex}`;
      try {
        const { calc, snapshot, reads } = await price(port, at);
        const elements = new Map([...snapshot.nodes, ...snapshot.segments].map((e) => [e.id, e]));
        const outside = new Set(outsideOf(calc, snapshot));
        const blockers = calc.blockers.map((b) => {
          const pair = b.proposal?.pair ?? b.closer.candidate?.pair;
          const key =
            b.kind === "inferred-join" &&
            pair?.every((end) => elements.has(Number(end.split(":")[0])))
              ? JOIN_KEY(elements, pair)
              : null;
          return { id: b.id, kind: b.kind, elementId: b.elementId, says: b.detail, join: key };
        });
        rows.push({
          ...port,
          error: null,
          claim: calc.claim.kind,
          requiredEspInWg: calc.totals.requiredEspInWg,
          writable: calc.claim.kind === "complete" && calc.blockers.length === 0,
          blockers: blockers.map((b) => ({ ...b, accepted: !!b.join && !!assumptions[b.join] })),
          outside: [...outside],
          reads,
        });
      } catch (error) {
        rows.push({
          ...port,
          error: error instanceof Error ? error.message : String(error),
          claim: null,
          requiredEspInWg: null,
          writable: false,
          blockers: [],
          outside: [],
          reads: null,
        });
      }
    }
    if (accept)
      for (const { join } of rows.flatMap((row) => row.blockers))
        if (join)
          assumptions[join] ??= {
            value: { kind: "verdict", verdict: "connect" },
            by: "human",
            ref: "measure",
          };
    const accepted = Object.keys(assumptions);
    if (accepted.length === before || round === MOST_ROUNDS)
      return {
        airflow: flow.terminalFlow.slot,
        rounds: round,
        settled: accepted.length === before,
        accepted,
        rows,
      };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  if (process.argv[2] === "--tables") {
    const ids = LOSS_RULES.flatMap((rule) => [rule.table, ...rule.options, rule.fallback ?? []]);
    console.log(JSON.stringify([...new Set(ids.flat())].sort()));
    process.exit(0);
  }
  const folder = process.argv[2]!;
  const given = JSON.parse(readFileSync(`${folder}/fans-reach-given.json`, "utf8")) as {
    ports: Port[];
    tables: World["tables"];
    parameters: Record<string, string> | null;
  };
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const say = (line: unknown) => process.stdout.write(`${JSON.stringify(line)}\n`);
  let turn: Promise<unknown> = Promise.resolve();
  const read = (ask: Ask): Promise<Reading> => {
    const answer = turn.then(async () => {
      say({ read: ask });
      const { file, seconds, error } = JSON.parse(String((await lines.next()).value)) as {
        file: string;
        seconds: number;
        error?: string;
      };
      if (error) throw Error(error);
      return { body: toCapture(JSON.parse(readFileSync(file, "utf8")) as DuctSnapshot), seconds };
    });
    turn = answer.catch(() => null);
    return answer;
  };
  const world = { ports: given.ports, tables: given.tables, read };
  const firm: Settings = given.parameters
    ? [
        {
          tier: "firm",
          home: "firm",
          name: null,
          path: null,
          sha256: null,
          json: { parameters: given.parameters },
        },
      ]
    : [];
  const cases = {
    today: { accept: false, rounds: 0, settings: [] },
    further: { accept: false, rounds: PRODUCT_ROUNDS, settings: [] },
    a: { accept: true, rounds: 0, settings: [] },
    b: { accept: true, rounds: MOST_ROUNDS, settings: [] },
    ...(given.parameters ? { c: { accept: true, rounds: MOST_ROUNDS, settings: firm } } : {}),
  };
  for (const [name, options] of Object.entries(cases)) {
    try {
      const measured = await measure(world, options);
      writeFileSync(`${folder}/fans-reach-${name}.json`, JSON.stringify(measured));
      say({ done: name });
    } catch (error) {
      say({ done: name, error: String(error) });
    }
  }
  process.exit(0);
}
