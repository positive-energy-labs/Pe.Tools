import { isDeepStrictEqual } from "node:util";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { Refused, sha256Hex } from "@pe/host-core";
import { openApertureMcp, withApertureMcp, type ApertureMcp } from "@pe/mcps/aperture";
import { Effect } from "effect";
import { z } from "zod";

const command = "time::log-entry";
const receipt = "pi::proposal-receipt";
const activity = z.enum([
  "pm",
  "m-design",
  "m-loads",
  "e-design",
  "p-design",
  "coordination",
  "qaqc",
  "ca",
  "general",
]);
const category = z.enum([
  "leave-admin",
  "training",
  "internal-meetings",
  "team-social",
  "admin",
  "business-dev",
]);
const unbilledReason = z.enum(["contract", "e-and-o", "pro-bono", "other"]);

// Deliberately narrower than the command. No corrections, non-finite numbers or extra fields.
// Decode a private copy before any await. No transformations, including trimming or rounding.
const entry = z
  .strictObject({
    day: z.iso.date(),
    hours: z.number().positive().max(24),
    activity,
    line: z.string().regex(/^\S+$/).optional(),
    category: category.optional(),
    detail: z.string().optional(),
    unbilledReason: unbilledReason.optional(),
  })
  .refine((e) => (e.line === undefined) !== (e.category === undefined));
const entryKey = z.string().regex(/^e[0-9a-z]{16}$/);
const acceptance = z.object({
  acceptanceId: z.uuid(),
  day: z.iso.date(),
  payloadDigest: z.string().regex(/^[a-f0-9]{64}$/),
  payload: z.array(entry).min(1).max(64),
  keys: z.array(entryKey).min(1).max(64),
});
type Acceptance = {
  acceptanceId: string;
  day: string;
  payloadDigest: string;
  payload: readonly z.input<typeof entry>[];
  keys: readonly string[];
};
type Destination = { person: string; label: string; week: string };
/** One send of one logical entry: its own key and attempt, never a list position. */
type Confirmation = Destination &
  Omit<Acceptance, "payload" | "keys"> & { entry: string; attempt: number };
type Receipt = { state: "proposed"; proposalId: string } | { state: "ambiguous" };
type Outcome = Receipt | { state: "refused" };

/** The proposal key names the logical entry and its attempt, not an acceptance or a position, so
 * a new acceptance of the same entry can never mint a second key for it. The digest binds the
 * exact arguments sent. */
const keyOf = (
  { day, entry: logical, attempt }: { day: string; entry: string; attempt: number },
  args: z.input<typeof entry>,
) => `pe:time:${day}:${logical}#${attempt}@${sha256Hex(canonicalRouteInput(args)).slice(0, 12)}`;

/** The Host's ledger, on the caller's own fiber: no callback leaves it. */
type Outbox = {
  /** Revalidate the current acceptance, draft and window, and commit the entry's next attempt
   * while nothing blocks it, or refuse. */
  reserve: (
    confirmation: Confirmation,
    args: z.output<typeof entry>,
    key: string,
  ) => Effect.Effect<void, Refused>;
  finish: (key: string, outcome: Outcome) => Effect.Effect<void, Refused>;
};

function refuse(problem: string, message: string): never {
  throw new Refused({ problem, message, status: 409 });
}

function acceptedCopy(input: Acceptance) {
  const result = acceptance.safeParse(input);
  if (
    !result.success ||
    result.data.keys.length !== result.data.payload.length ||
    new Set(result.data.keys).size !== result.data.keys.length ||
    result.data.payload.some((e) => e.day !== result.data.day) ||
    sha256Hex(canonicalRouteInput(result.data.payload)) !== result.data.payloadDigest
  )
    refuse("time.acceptance-changed", "Review the accepted entries again before proposing.");
  return result.data;
}

// Compare the advertised command as data. Never compile a validator supplied by the gateway.
const string = { type: "string" };
const supportedArgs = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    day: string,
    hours: {
      anyOf: [{ type: "number" }, { type: "string", enum: ["Infinity", "-Infinity", "NaN"] }],
    },
    line: { $ref: "#/$defs/Id%3Ccontracts::line%3E" },
    category: { ...string, enum: category.options },
    activity: { ...string, enum: activity.options },
    detail: string,
    unbilledReason: { ...string, enum: unbilledReason.options },
    supersedes: { $ref: "#/$defs/Id%3Ctime::entry%3E" },
  },
  required: ["day", "hours", "activity"],
  additionalProperties: true,
  $defs: { "Id<contracts::line>": string, "Id<time::entry>": string },
};

const proposalKey = z.strictObject({
  type: z.literal("string"),
  minLength: z.literal(1),
  maxLength: z.literal(128),
  pattern: z.literal("^[A-Za-z0-9:._#@-]{1,128}$"),
  description: z.string().optional(),
});
const expectedPersonSchema = z.strictObject({
  type: z.literal("string"),
  minLength: z.literal(1),
  description: z.string().optional(),
});
const proposalSchema = z.strictObject({
  additionalProperties: z.literal(false),
  type: z.literal("object"),
  required: z.tuple([z.literal("command"), z.literal("args")]),
  properties: z.strictObject({
    command: z.strictObject({ type: z.literal("string") }),
    args: z.strictObject({ type: z.literal("object") }),
    cites: z.strictObject({
      type: z.literal("array"),
      items: z.strictObject({ type: z.literal("string") }),
    }),
    root: z.strictObject({ type: z.literal("string"), description: z.string().optional() }),
    key: proposalKey,
    expectedPerson: expectedPersonSchema,
    requireEditableWeek: z.strictObject({
      type: z.literal("boolean"),
      enum: z.tuple([z.literal(true)]),
      description: z.string().optional(),
    }),
  }),
});
const receiptSchema = z.strictObject({
  $schema: z.literal("https://json-schema.org/draft/2020-12/schema"),
  type: z.literal("object"),
  properties: z.strictObject({ key: proposalKey, expectedPerson: expectedPersonSchema }),
  required: z
    .array(z.string())
    .refine((fields) => isDeepStrictEqual(fields.toSorted(), ["expectedPerson", "key"])),
  additionalProperties: z.literal(true),
});
const catalogRow = z.object({
  id: z.string(),
  kind: z.enum(["command", "projection"]),
  real: z.literal(true),
  args: z.string(),
});

function unsupported(): never {
  return refuse(
    "tc.contract-changed",
    "The Current must support proposal receipts and check the account and editable week when saving.",
  );
}

function toolFor({ tools }: ApertureMcp, suffix: string) {
  const matches = tools.filter((t) => t.name === suffix || t.name.endsWith("_" + suffix));
  if (matches.length !== 1) unsupported();
  return { tool: matches[0], prefix: matches[0].name.slice(0, -suffix.length) };
}

async function advertisedArgs(
  mcp: ApertureMcp,
  find: Tool,
  id: string,
  kind: "command" | "projection",
): Promise<unknown> {
  const result = await mcp.call(find, { query: id });
  if (result.error) unsupported();
  const rows = z.tuple([catalogRow]).safeParse(JSON.parse(result.text));
  if (!rows.success || rows.data[0].id !== id || rows.data[0].kind !== kind) unsupported();
  return JSON.parse(rows.data[0].args);
}

async function receiptTools(mcp: ApertureMcp) {
  const { tool: find, prefix } = toolFor(mcp, "tc_find");
  const { tool: read, prefix: readPrefix } = toolFor(mcp, "tc_read");
  if (
    prefix !== readPrefix ||
    !receiptSchema.safeParse(await advertisedArgs(mcp, find, receipt, "projection")).success
  )
    unsupported();
  return { find, read, prefix };
}

async function discover(mcp: ApertureMcp) {
  const { tool: write, prefix } = toolFor(mcp, "tc_do");
  if (!proposalSchema.safeParse(write.inputSchema).success) unsupported();
  const { find, read, prefix: readPrefix } = await receiptTools(mcp);
  if (
    prefix !== readPrefix ||
    !isDeepStrictEqual(await advertisedArgs(mcp, find, command, "command"), supportedArgs)
  )
    unsupported();
  return { write, read };
}

const who = z.object({
  id: z.string().max(256).regex(/^\S+$/),
  name: z.string().max(256).regex(/\S/),
  via: z.string(),
});
const openWeek = z.object({
  week: z.string(),
  status: z.literal("open"),
  submitted: z.literal(false),
  reviewed: z.literal(false),
});

type Tool = ApertureMcp["tools"][number];

function weekOf(day: string) {
  const date = Temporal.PlainDate.from(day);
  return `${date.yearOfWeek}-W${String(date.weekOfYear).padStart(2, "0")}`;
}

async function view(
  mcp: ApertureMcp,
  read: Tool,
  projection: string,
  args: Record<string, string>,
): Promise<unknown> {
  const response = await mcp.call(read, { projection, args });
  return response.error ? undefined : JSON.parse(response.text);
}

async function identity(mcp: ApertureMcp, read: Tool) {
  const result = who.safeParse(await view(mcp, read, "people::whoami", {}));
  if (
    !result.success ||
    result.data.name.trim() === "?" ||
    result.data.via !== `person:${result.data.id}`
  )
    refuse("tc.identity", "The Current could not confirm your account.");
  return result.data;
}

async function destinationFor(mcp: ApertureMcp, read: Tool, day: string): Promise<Destination> {
  const week = weekOf(day);
  // my-week has no person field. Check the account on both sides of that read.
  // The write also requires The Current to check the person and week atomically.
  const person = await identity(mcp, read);
  const sheet = openWeek.safeParse(await view(mcp, read, "time::my-week", { week }));
  if (!sheet.success || sheet.data.week !== week)
    refuse("tc.week", "The Current must confirm an open, unreviewed week before proposing.");
  if (!isDeepStrictEqual(person, await identity(mcp, read)))
    refuse("tc.identity", "The Current account changed. Check the destination again.");
  return { person: person.id, label: person.name, week };
}

/** The Current 0ba0fbf's exact tc_do refusals that hold nothing (wave/T2/tc-key.md). Each is
 * checked before any write. `proposal-key-reused` is left out on purpose: it says the key already
 * holds another request, so it is unknown, never final. Any other text is unknown too. */
const finalRefusals = new Set([
  "refused (unauthorized): sign in with an authorized account",
  "refused (proposable): choose a real command outside the proposal group",
  "refused (proposal-args): check tc_find. Keyed time needs a valid day, no supersedes, expectedPerson and requireEditableWeek true",
  "refused (proposal-args): supply a command string, an args object and only fields listed by tools/list",
  "refused (proposal-person): confirm the signed-in person again with people::whoami",
  "refused (proposal-identity): reconnect through a verified OAuth application",
  "refused (proposal-key): provide a valid proposal key as shown by tools/list",
  "refused (proposal-key): use 1 to 128 characters matching the tools/list key pattern",
  "refused (week-open): the entry week is no longer editable",
]);

async function sendOnce(
  mcp: ApertureMcp,
  write: Tool,
  args: z.output<typeof entry>,
  key: string,
  expectedPerson: string,
): Promise<Outcome> {
  try {
    const result = await mcp.call(write, {
      command,
      args,
      cites: [key],
      key,
      expectedPerson,
      requireEditableWeek: true,
    });
    if (result.error)
      return finalRefusals.has(result.text) ? { state: "refused" } : { state: "ambiguous" };
    const match =
      /^proposed ([A-Za-z0-9_-]{1,256}) \(key ([A-Za-z0-9:._#@-]{1,128}), (?:created|recovered)\)$/.exec(
        result.text,
      );
    if (match?.[2] === key) return { state: "proposed", proposalId: match[1] };
  } catch {
    // A lost response can follow a committed proposal. Never repeat the call.
  }
  return { state: "ambiguous" };
}

async function preflight<T>(
  gateway: string,
  day: string,
  run: (destination: Destination, mcp: ApertureMcp, write: Tool) => Promise<T>,
): Promise<T> {
  try {
    return await withApertureMcp(gateway, async (mcp) => {
      const { write, read } = await discover(mcp);
      return run(await destinationFor(mcp, read, day), mcp, write);
    });
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused({
      problem: "tc.unavailable",
      status: 503,
      message: "Could not verify The Current through Aperture.",
    });
  }
}

export async function inspectDelivery(gateway: string, accepted: Acceptance): Promise<Destination> {
  return preflight(gateway, acceptedCopy(accepted).day, async (destination) => destination);
}

const unreachable = () =>
  new Refused({
    problem: "tc.unavailable",
    status: 503,
    message: "Could not verify The Current through Aperture.",
  });
/** One step against The Current. Only a fixed Host refusal crosses; never raw MCP text. */
const step = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (e) => (e instanceof Refused ? e : unreachable()) });

/** Preflight, reserve, send once, finish: one MCP session, held as a resource. A lost reply or an
 * interruption after the reservation leaves the row uncertain, never free to send again. */
export function proposeEntry(
  gateway: string,
  accepted: Acceptance,
  confirmation: Confirmation,
  outbox: Outbox,
): Effect.Effect<Outcome, Refused> {
  return Effect.gen(function* () {
    const { day, args, key, confirmed } = yield* Effect.try({
      try: () => {
        const { acceptanceId, day, payload, payloadDigest, keys } = acceptedCopy(accepted);
        const confirmed = { ...confirmation };
        const args = payload[keys.indexOf(confirmed.entry)];
        if (
          confirmed.acceptanceId !== acceptanceId ||
          confirmed.day !== day ||
          confirmed.payloadDigest !== payloadDigest ||
          !Number.isSafeInteger(confirmed.attempt) ||
          confirmed.attempt < 1 ||
          !args
        )
          refuse("time.acceptance-changed", "Confirm the exact accepted entry before proposing.");
        return { day, args, key: keyOf(confirmed, args), confirmed };
      },
      catch: (e) => (e instanceof Refused ? e : unreachable()),
    });
    return yield* Effect.acquireUseRelease(
      step(() => openApertureMcp(gateway)),
      ({ mcp }) =>
        Effect.gen(function* () {
          const { write, read } = yield* step(() => discover(mcp));
          const destination = yield* step(() => destinationFor(mcp, read, day));
          if (
            confirmed.person !== destination.person ||
            confirmed.label !== destination.label ||
            confirmed.week !== destination.week
          )
            return yield* new Refused({
              problem: "tc.destination",
              status: 409,
              message: "Confirm the current account and week before proposing.",
            });
          yield* outbox.reserve(confirmed, args, key);
          // Never rejects: a lost response is ambiguous, and the call is never repeated.
          const outcome = yield* Effect.promise(() =>
            sendOnce(mcp, write, args, key, destination.person),
          );
          yield* outbox.finish(key, outcome).pipe(
            Effect.mapError(
              () =>
                new Refused({
                  problem: "time.delivery-unknown",
                  status: 409,
                  message:
                    "Could not save the proposal result. Check The Current before taking further action.",
                }),
            ),
          );
          return outcome;
        }),
      ({ close }) => Effect.promise(close),
    );
  });
}

const uncertain = z.object({
  key: z.string(),
  day: z.iso.date(),
  entry: entryKey,
  attempt: z.int().positive(),
  args: entry,
  state: z.enum(["proposing", "ambiguous"]),
  person: who.shape.id,
  label: who.shape.name,
  week: z.string(),
});
type Uncertain = Destination & {
  key: string;
  day: string;
  entry: string;
  attempt: number;
  args: z.input<typeof entry>;
  state: string;
};
const found = z.strictObject({
  key: z.string(),
  proposalId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
});

/** A lookup never sends the payload or reopens delivery. A week can close and a verdict can
 * arrive after proposing. Only a scoped receipt establishes that The Current got this entry. */
export async function reconcileEntry(gateway: string, row: Uncertain): Promise<Receipt> {
  const parsed = uncertain.safeParse(row);
  if (
    !parsed.success ||
    parsed.data.args.day !== parsed.data.day ||
    parsed.data.key !== keyOf(parsed.data, parsed.data.args) ||
    parsed.data.week !== weekOf(parsed.data.day)
  )
    refuse("time.reservation", "Check the original uncertain proposal before looking it up.");
  const { key, person, label } = parsed.data;
  try {
    return await withApertureMcp<Receipt>(gateway, async (mcp) => {
      const { read } = await receiptTools(mcp);
      const current = await identity(mcp, read);
      if (current.id !== person || current.name !== label) return { state: "ambiguous" };
      const hit = found.safeParse(await view(mcp, read, receipt, { key, expectedPerson: person }));
      return hit.success && hit.data.key === key
        ? { state: "proposed", proposalId: hit.data.proposalId }
        : { state: "ambiguous" };
    });
  } catch {
    // Includes unavailable discovery, authentication failure, and missing or malformed answers.
    return { state: "ambiguous" };
  }
}
