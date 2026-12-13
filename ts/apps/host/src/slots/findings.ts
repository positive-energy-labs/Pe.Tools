import { stampSchema } from "@pe/host-contracts/agent";
import {
  admitsVerdict,
  FINDING_KINDS,
  FINDINGS_DOORS,
  FINDINGS_OWNER,
  findingSchema,
  findingsWorkSchema,
  type Finding,
} from "@pe/host-contracts/agent/slots";
import { subjectName } from "@pe/host-contracts/agent/subject-ref";
import { Context, Effect } from "effect";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import {
  bindWork,
  refusalText,
  workHandle,
  type Caller,
  type RouteStatePatch,
  type WorkHandle,
  type WorkKey,
} from "@pe/host-contracts/agent";
import { commands } from "@pe/product-catalog/actions";

import {
  defineCommand,
  type Command as CoreCommand,
  type RevitFleet,
  type Writer,
} from "@pe/host-core";
import { productIO, productRefusal, productTry } from "@pe/host-internal/product-command";
import type { RouteWorkspace } from "@pe/runtime";
import type { DesktopHostConfigValue } from "../desktop-config.ts";
import { fleetCurrentDocumentEffect } from "../fleet-helpers.ts";

type Stamp = z.output<typeof stampSchema>;

/*
 * The host side of findings (ADR 0035 rule 9, ADR 0042 rule 5): four catalog doors over one Work per
 * document under owner key `findings`. `say` mints the id and stamps `said`; `rule` reaches only
 * `verdict`; `retract` removes the record; `list` is a Read. None is a ModelWrite. Clock and IDs
 * come from `FindingsRuntime` in the Host Layer (zero module globals).
 */

export interface FindingsRuntimeValue {
  readonly clock: { readonly now: () => string };
  readonly ids: { readonly mint: () => string };
}

/** Injectable clock and ID generator provided by the Host Layer for `findings.*` commands. */
export class FindingsRuntime extends Context.Reference<FindingsRuntimeValue>("pe/FindingsRuntime", {
  defaultValue: () => ({
    clock: { now: () => new Date().toISOString() },
    ids: { mint: () => randomUUID() },
  }),
}) {}

/** Only a person or Pea writes a finding. Exhaustive: a new caller kind must be ruled on here. */
function author(caller: Caller): Stamp["by"] {
  switch (caller.kind) {
    case "pea":
      return "pea";
    case "human":
      return "human";
    case "external-mcp":
    case "page":
    case "service":
    case "anonymous":
      throw productRefusal(
        `Only a person or Pea writes a finding, not a ${caller.kind} caller`,
        "findings.caller",
      );
    default:
      return caller satisfies never;
  }
}

const heldFindings = (workspace: RouteWorkspace, key: WorkKey) =>
  productIO(
    "findings.read",
    async () =>
      findingsWorkSchema.parse((await workspace.view(key, FINDINGS_OWNER))?.doc ?? {}).findings,
  );

const oneFinding = (workspace: RouteWorkspace, key: WorkKey, id: string) =>
  Effect.gen(function* () {
    const finding = (yield* heldFindings(workspace, key))[id];
    if (!finding) return yield* productRefusal(`No finding ${id} on this document`);
    return finding;
  });

const writeFinding = (
  workspace: RouteWorkspace,
  handle: WorkHandle,
  by: Writer,
  ids: FindingsRuntimeValue["ids"],
  label: string,
  patch: RouteStatePatch,
) =>
  Effect.gen(function* () {
    const result = yield* productIO("findings.write", () =>
      workspace.write(handle.key, FINDINGS_OWNER, by, {
        kind: "apply",
        press: `finding:${ids.mint()}`,
        label,
        expectedRevision: handle.revision,
        patches: [patch],
      }),
    );
    if (!result.ok) return yield* productRefusal(refusalText(result), "findings.write");
    return { revision: result.revision };
  });

export const findingsExecutors = (
  workspace: RouteWorkspace | undefined,
  fleet: Pick<RevitFleet["Service"], "roster">,
  config?: Pick<DesktopHostConfigValue, "stateTree">,
  runtime: FindingsRuntimeValue = FindingsRuntime.defaultValue(),
): Record<string, CoreCommand<any, any>> => {
  const { clock, ids } = runtime;
  const footprint = config ? [{ kind: "directory" as const, path: config.stateTree().work }] : [];

  const bindDoc = <I extends { work?: WorkHandle }>(
    input: I,
    ctx: import("@pe/host-core").BindContext,
    write: boolean,
  ) =>
    Effect.gen(function* () {
      if (!workspace) return yield* productRefusal("Work storage is unavailable");
      const byAuthor = write
        ? yield* productTry("findings.caller", () => author(ctx.by.caller))
        : null;
      const target = ctx.target;
      if (target?.kind !== "document")
        return yield* productRefusal("Findings are written on one open document");
      yield* fleetCurrentDocumentEffect(fleet, "fence" in target ? target : target.key, "project");
      const key = bindWork(FINDINGS_OWNER, target.key);
      const revision =
        input.work?.key.route === FINDINGS_OWNER
          ? input.work.revision
          : ((yield* productIO("findings.read", () => workspace.view(key, FINDINGS_OWNER)))
              ?.revision ?? 0);
      return {
        prepared: { ...input, work: workHandle(key, revision), by: ctx.by, byAuthor },
        target,
        claims: [],
        consumes: [],
        footprint: write ? footprint : [],
      };
    });

  const { list, say, rule, retract } = FINDINGS_DOORS;
  return {
    [list]: defineCommand(
      { key: list, input: commands[list].input },
      {
        bind: (input, ctx) => bindDoc(input, ctx, false),
        run: (p) =>
          Effect.map(heldFindings(workspace!, p.work.key), (all) => ({
            result: {
              findings: Object.values(all)
                .filter((f) => p.subject === undefined || f.subject === p.subject)
                .sort((a, b) => a.said.at.localeCompare(b.said.at)),
            },
          })),
      },
    ),
    [say]: defineCommand(
      { key: say, input: commands[say].input },
      {
        bind: (input, ctx) => bindDoc(input, ctx, true),
        run: (p) =>
          Effect.gen(function* () {
            const { work, verdict, by, byAuthor, ...said } = p;
            const stamp = { by: byAuthor!, at: clock.now() };
            const parsed = findingSchema.safeParse({
              ...said,
              id: ids.mint(),
              said: stamp,
              ...(verdict === undefined ? {} : { verdict: { ...stamp, value: verdict } }),
            });
            if (!parsed.success) return yield* productRefusal(z.prettifyError(parsed.error));
            const finding: Finding = parsed.data;
            const { revision } = yield* writeFinding(
              workspace!,
              work,
              by,
              ids,
              `${finding.kind} on ${subjectName(finding.subject)}`,
              { path: ["findings", finding.id], value: finding },
            );
            return { result: { id: finding.id, revision } };
          }),
      },
    ),
    [rule]: defineCommand(
      { key: rule, input: commands[rule].input },
      {
        bind: (input, ctx) => bindDoc(input, ctx, true),
        run: (p) =>
          Effect.gen(function* () {
            const finding = yield* oneFinding(workspace!, p.work.key, p.id);
            if (p.value !== null && !admitsVerdict(finding.kind, p.value))
              return yield* productRefusal(
                finding.kind === "note"
                  ? "A note takes no ruling"
                  : `A ${finding.kind} is ruled ${FINDING_KINDS[finding.kind].join(", ")}, not ${p.value}`,
              );
            const result = yield* writeFinding(
              workspace!,
              p.work,
              p.by,
              ids,
              `${p.value ?? "no ruling"} on ${finding.kind} ${p.id}`,
              {
                path: ["findings", p.id, "verdict"],
                ...(p.value === null
                  ? {}
                  : { value: { by: p.byAuthor!, at: clock.now(), value: p.value } }),
              },
            );
            return { result };
          }),
      },
    ),
    [retract]: defineCommand(
      { key: retract, input: commands[retract].input },
      {
        bind: (input, ctx) => bindDoc(input, ctx, true),
        run: (p) =>
          Effect.gen(function* () {
            const finding = yield* oneFinding(workspace!, p.work.key, p.id);
            const result = yield* writeFinding(
              workspace!,
              p.work,
              p.by,
              ids,
              `retract ${finding.kind} ${p.id}`,
              { path: ["findings", p.id] },
            );
            return { result };
          }),
      },
    ),
  };
};
