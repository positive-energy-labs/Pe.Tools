import { isDeepStrictEqual } from "node:util";
import { canonicalRouteInput } from "@pe/host-contracts/agent";
import { Refused, sha256Hex } from "@pe/host-core";
import { withApertureMcp, type ApertureMcp } from "@pe/mcps/aperture";
import { z } from "zod";

const command = "time::log-entry";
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
const acceptance = z.object({
  acceptanceId: z.uuid(),
  day: z.iso.date(),
  payloadDigest: z.string().regex(/^[a-f0-9]{64}$/),
  payload: z.array(entry).min(1).max(64),
});
type Acceptance = {
  acceptanceId: string;
  day: string;
  payloadDigest: string;
  payload: readonly z.input<typeof entry>[];
};
type Destination = { person: string; label: string; week: string };
type Confirmation = Destination & Omit<Acceptance, "payload"> & { index: number };
type Outcome =
  | { state: "proposed"; proposalId: string }
  | { state: "refused" }
  | { state: "ambiguous" };
type Outbox = {
  /** Revalidate current acceptance and commit a unique (acceptanceId, index) or throw. */
  reserve: (confirmation: Confirmation, key: string) => void | Promise<void>;
  finish: (key: string, outcome: Outcome) => void | Promise<void>;
};

function refuse(problem: string, message: string): never {
  throw new Refused({ problem, message, status: 409 });
}

function acceptedCopy(input: Acceptance) {
  const result = acceptance.safeParse(input);
  if (
    !result.success ||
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
    key: z.strictObject({
      type: z.literal("string"),
      minLength: z.literal(1),
      maxLength: z.literal(128),
      pattern: z.literal("^[A-Za-z0-9:._#@-]{1,128}$"),
      description: z.string().optional(),
    }),
    expectedPerson: z.strictObject({
      type: z.literal("string"),
      minLength: z.literal(1),
      description: z.string().optional(),
    }),
    requireEditableWeek: z.strictObject({
      type: z.literal("boolean"),
      enum: z.tuple([z.literal(true)]),
      description: z.string().optional(),
    }),
  }),
});
const catalogRow = z.object({
  id: z.literal(command),
  kind: z.literal("command"),
  real: z.literal(true),
  args: z.string(),
});

function unsupported(): never {
  return refuse(
    "tc.contract-changed",
    "The Current must support a proposal key and check your account and editable week when saving.",
  );
}

async function discover({ tools, call }: ApertureMcp) {
  const writes = tools.filter((t) => /(?:^|_)tc_do$/.test(t.name));
  if (writes.length !== 1) unsupported();
  const write = writes[0];
  const prefix = write.name.slice(0, -"tc_do".length);
  const sibling = (suffix: string) => {
    const matches = tools.filter((t) => t.name === prefix + suffix);
    if (matches.length !== 1) unsupported();
    return matches[0];
  };
  if (!proposalSchema.safeParse(write.inputSchema).success) unsupported();
  const find = sibling("tc_find");
  const read = sibling("tc_read");
  const result = await call(find, { query: command });
  if (result.error) unsupported();
  const rows = z.tuple([catalogRow]).safeParse(JSON.parse(result.text));
  if (!rows.success || !isDeepStrictEqual(JSON.parse(rows.data[0].args), supportedArgs))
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

async function destinationFor(mcp: ApertureMcp, read: Tool, day: string): Promise<Destination> {
  const date = Temporal.PlainDate.from(day);
  const week = `${date.yearOfWeek}-W${String(date.weekOfYear).padStart(2, "0")}`;
  const view = async (projection: string, args: Record<string, string>): Promise<unknown> => {
    const response = await mcp.call(read, { projection, args });
    return response.error ? undefined : JSON.parse(response.text);
  };
  const identity = async () => {
    const result = who.safeParse(await view("people::whoami", {}));
    if (
      !result.success ||
      result.data.name.trim() === "?" ||
      result.data.via !== `person:${result.data.id}`
    )
      refuse("tc.identity", "The Current could not confirm your account.");
    return result.data;
  };
  // my-week has no person field. Check the account on both sides of that read.
  // The write also requires The Current to check the person and week atomically.
  const person = await identity();
  const sheet = openWeek.safeParse(await view("time::my-week", { week }));
  if (!sheet.success || sheet.data.week !== week)
    refuse("tc.week", "The Current must confirm an open, unreviewed week before proposing.");
  if (!isDeepStrictEqual(person, await identity()))
    refuse("tc.identity", "The Current account changed. Check the destination again.");
  return { person: person.id, label: person.name, week };
}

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
    if (result.error && /^refused \([a-z0-9-]+\): /.test(result.text)) return { state: "refused" };
    const match =
      /^proposed ([A-Za-z0-9_-]{1,256}); nothing changes until your person says yes in TC$/.exec(
        result.text,
      );
    if (!result.error && match) return { state: "proposed", proposalId: match[1] };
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

export async function proposeEntry(
  gateway: string,
  accepted: Acceptance,
  confirmation: Confirmation,
  outbox: Outbox,
): Promise<Outcome> {
  const { acceptanceId, day, payload, payloadDigest } = acceptedCopy(accepted);
  const confirmed = { ...confirmation };
  const { index } = confirmed;
  if (
    confirmed.acceptanceId !== acceptanceId ||
    confirmed.day !== day ||
    confirmed.payloadDigest !== payloadDigest ||
    !Number.isSafeInteger(index) ||
    !payload[index]
  )
    refuse("time.acceptance-changed", "Confirm the exact accepted entry before proposing.");
  const key = `pe:time:${acceptanceId}#${index}@${payloadDigest.slice(0, 12)}`;
  return preflight(gateway, day, async (destination, mcp, write) => {
    if (
      confirmed.person !== destination.person ||
      confirmed.label !== destination.label ||
      confirmed.week !== destination.week
    )
      refuse("tc.destination", "Confirm the current account and week before proposing.");
    await outbox.reserve(confirmed, key);
    const outcome = await sendOnce(mcp, write, payload[index], key, destination.person);
    try {
      await outbox.finish(key, outcome);
    } catch {
      refuse(
        "time.delivery-unknown",
        "Could not save the proposal result. Check The Current before taking further action.",
      );
    }
    return outcome;
  });
}
