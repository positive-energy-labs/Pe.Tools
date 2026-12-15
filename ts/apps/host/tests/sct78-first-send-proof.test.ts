/**
 * SCT-78: a refusal its producer raises in `bind` (before the journal records or sends anything)
 * proves a FIRST submission never ran; a resend's refusal proves nothing about the earlier attempt.
 * Real in-process host (sct75 harness), real clients: `submitAction` for `/actions` with its
 * persisted pending slot, and the real `pea host call` CLI for `/pe/do` with its do-outbox file on
 * disk. Each site: a first send claims never-sent and lets the slot go; the paired resend of a
 * persisted slot claims nothing and keeps it. Nothing reaches the peer in either.
 */
import { canonicalRouteInput, type ActionAdmission } from "@pe/host-contracts/agent";
import { PeaCliCommands } from "@pe/mcps";
import { submitAction } from "@pe/product-catalog/client/actions";
import { claimDoOutbox, readOutbox, writeOutbox } from "@pe/runtime/context";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { cliDo } from "../../../packages/mcps/src/shared/scripting.ts";
import { boot, evidence, fenceOf, KEY, type H } from "./sct75-harness.ts";

const exact = { kind: "document", key: KEY, fence: fenceOf("a"), session: "revit-a" } as const;
const work = {
  key: { binding: "file", route: "settings", file: { home: "user", path: "Settings/user.json" } },
  revision: 9,
};
/** Each producer this change certifies, as a person's request that it refuses in `bind`. */
const SITES = [
  {
    site: "gateway Internal leaf (fleet-helpers.ts commandLeafRefusal)",
    code: "capability.not-actionable",
    admission: { key: "revit.apply.command.execute", target: exact, input: { commandId: "ID_X" } },
  },
  {
    site: "native-input.ts validateNativeInput",
    code: "native.input",
    admission: { key: "revit.context.navigate", target: exact, input: { bogus: 1 } },
    cli: { key: "revit.context.navigate", documentKey: KEY, bridgeSessionId: "revit-a" },
    edited: { bogus: 2 },
  },
  {
    site: "gateway input validation (ts-only schema)",
    code: "input.invalid",
    admission: { key: "pointers.dismiss", target: { kind: "host" }, input: { bogus: 1 } },
    cli: { key: "pointers.dismiss" },
    edited: { bogus: 2 },
  },
  {
    site: "product-command.ts readProductWork",
    code: "action.stale_revision",
    admission: { key: "settings.apply", target: { kind: "host" }, input: { work } },
    cli: { key: "settings.apply" },
    edited: { work: { ...work, revision: 8 } },
  },
] as const;

const doOutboxOnDisk = (h: H): string[] =>
  readdirSync(h.stateDir, { recursive: true, encoding: "utf8" })
    .filter((f) => /(^|[\\/])do-outbox[\\/][^\\/]+\.json$/.test(f))
    .map(
      (f) =>
        (JSON.parse(readFileSync(join(h.stateDir, f), "utf8")) as { actionId: string }).actionId,
    );
const peaHostCall = (h: H, values: Record<string, unknown>) =>
  new PeaCliCommands({ hostBaseUrl: h.base, timeoutMs: 5_000 })
    .hostCommand()
    .subCommands.call.run({
      values: { host: h.base, ...values },
      explicit: {},
      positionals: [],
      commandPath: ["host", "call"],
    } as never)
    .then(
      () => undefined,
      (error: Error) => error,
    );

test("SCT-78 a first send refused in bind is proven unsent; a resend's refusal is not", async () => {
  const h = await boot();
  try {
    for (const { site, code, admission } of SITES) {
      const slotOf = (id: string) => `pe-action:${h.base}:${id}:${canonicalRouteInput(null)}`;
      const send = async (c: string, id: string) => {
        const from = h.sent.length;
        const error = await submitAction(
          { id, ...admission } as ActionAdmission,
          h.base,
          5_000,
        ).then(
          () => undefined,
          (e: Error & { notDispatched?: boolean; refusal?: { code: string } }) => e,
        );
        const out = {
          site,
          message: error?.message ?? null,
          claims: error?.notDispatched === true,
          pending: readOutbox(slotOf(id))?.id ?? null,
          dispatched: h.sent.length - from,
        };
        evidence({ case: `sct78/actions/${code}/${c}`, ...out });
        return out;
      };
      // The producer's own code, as the `/actions` wire carries it (the client's error keeps only
      // the sentence for these untyped refusals).
      const res = await fetch(`${h.base}/actions`, {
        method: "POST",
        headers: h.auth,
        body: JSON.stringify({ id: randomUUID(), ...admission }),
      });
      const { error } = (await res.json()) as {
        error?: { code?: string; details?: { notDispatched?: boolean } };
      };
      const wire = { status: res.status, code: error?.code, claims: error?.details?.notDispatched };
      evidence({ case: `sct78/actions/${code}/wire`, ...wire });
      expect.soft(wire, site).toEqual({ status: 409, code, claims: true });
      // First submission: the producer's proof reaches the client, which lets the slot go.
      const first = await send("first-send", randomUUID());
      expect(first.message, site).toContain("refused");
      expect.soft(first, site).toMatchObject({ claims: true, pending: null, dispatched: 0 });
      // The same request resent from a persisted slot: an earlier attempt may have run.
      const resendId = randomUUID();
      writeOutbox(slotOf(resendId), {
        id: resendId,
        admission: { id: resendId, ...admission } as ActionAdmission,
        sentAt: new Date().toISOString(),
      });
      const resend = await send("resend", resendId);
      expect.soft(resend, site).toMatchObject({ claims: false, pending: resendId, dispatched: 0 });
    }
  } finally {
    await h.close();
  }
});

test("SCT-78 the real CLI lets a proven first send go, keeps a resend, and keeps immutability", async () => {
  const h = await boot();
  try {
    for (const { code, admission, ...rest } of SITES) {
      if (!("cli" in rest)) continue;
      const { cli, edited: corrected } = rest;
      const request = JSON.stringify(admission.input);
      const run = async (c: string, id: string, values: Record<string, unknown>) => {
        const from = h.sent.length;
        const error = await peaHostCall(h, { ...cli, actionId: id, ...values });
        const out = {
          threw: error?.message ?? null,
          onDisk: doOutboxOnDisk(h).includes(id),
          dispatched: h.sent.length - from,
        };
        evidence({ case: `sct78/cli/${code}/${c}`, ...out });
        return out;
      };
      // First send under an explicit id: proven unsent, the record goes.
      const id = randomUUID();
      expect(await run("first-send", id, { request })).toMatchObject({
        onDisk: false,
        dispatched: 0,
      });
      // The refused outcome the CLI prints is `cliDo`'s own, code and all (PeaCliCommands.ts).
      const target =
        "documentKey" in cli ? { target: { kind: "document", key: KEY, session: "revit-a" } } : {};
      const directId = randomUUID();
      const outcome = await cliDo({
        hostBaseUrl: h.base,
        actionId: directId,
        timeoutMs: 5_000,
        resolve: async () => ({ key: `op:${cli.key}`, input: admission.input, ...target }) as never,
      });
      const printed = {
        code: outcome.kind === "refused" ? outcome.code : outcome.kind,
        onDisk: doOutboxOnDisk(h).includes(directId),
      };
      evidence({ case: `sct78/cli/${code}/printed-outcome`, ...printed });
      expect.soft(printed).toEqual({ code, onDisk: false });
      // Recovery under the same explicit id with a corrected request is a fresh first send.
      const again = await run("same-id-edited", id, { request: JSON.stringify(corrected) });
      expect(again.threw ?? "").not.toContain("unacknowledged immutable request");
      expect(again).toMatchObject({ onDisk: false, dispatched: 0 });

      // A resend of a persisted record: its refusal proves nothing about the first send.
      const resendId = randomUUID();
      claimDoOutbox(h.base, resendId, {
        actionId: resendId,
        firstSentAt: new Date().toISOString(),
        request: { key: `op:${cli.key}`, input: admission.input, ...target } as never,
      });
      expect(await run("resend", resendId, {})).toMatchObject({ onDisk: true, dispatched: 0 });
      // The kept record still holds its request: a different one under that id is refused.
      const edited = await run("resend-edited", resendId, {
        request: JSON.stringify(corrected),
      });
      expect(edited.threw).toContain("unacknowledged immutable request");
      expect(edited.onDisk).toBe(true);
    }
  } finally {
    await h.close();
  }
});

test("SCT-78 a roster refusal renamed for the caller keeps its proof", async () => {
  const h = await boot();
  try {
    const res = await fetch(`${h.base}/call`, {
      method: "POST",
      headers: {
        ...h.auth,
        "x-pe-document-key": "sct78-gone",
        "x-pe-bridge-session-id": "revit-a",
      },
      body: JSON.stringify({ key: "bridge.sessions.summary" }),
    });
    const { error } = (await res.json()) as {
      error?: { code?: string; details?: { notDispatched?: boolean } };
    };
    const out = {
      status: res.status,
      code: error?.code,
      claims: error?.details?.notDispatched === true,
      dispatched: h.sent.length,
    };
    evidence({ case: "sct78/call/target.closed", ...out });
    expect(out).toMatchObject({ code: "target.closed", claims: true, dispatched: 0 });
  } finally {
    await h.close();
  }
});
