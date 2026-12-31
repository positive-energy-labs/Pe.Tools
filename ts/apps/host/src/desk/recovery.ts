import { type NativeProcess } from "@pe/host-contracts/agent";
import { type BindContext } from "@pe/host-core";
import { commands } from "@pe/product-catalog/actions";
import { Effect, Option } from "effect";
import { type DesktopHostConfigValue } from "../desktop-config.ts";
import { type RevitOperatorService } from "../local/revit-transport.ts";
import { MachineOwner, processOf } from "../machine.ts";
import { type Incarnation, sameProcessStartUtc, bindControl } from "./lifecycle.ts";

const lastOpenDocuments = Effect.fnUntraced(function* ({ pid, processStartUtc }: NativeProcess) {
  const machine = yield* Effect.serviceOption(MachineOwner);
  const read = Option.getOrUndefined(machine)
    ?.current()
    .revit.sessions?.find(({ row }) => {
      const proc = processOf(row);
      return proc?.pid === pid && sameProcessStartUtc(proc.processStartUtc, processStartUtc);
    });
  if (!read?.documents || !read.documentsLeg.observedAtUtc)
    return "The open documents could not be confirmed, and Pe.Tools has no earlier reading of them.";
  const names = read.documents.map(
    (doc) => doc.key.title ?? doc.key.modelPath ?? "Untitled document",
  );
  return `The open documents could not be confirmed. Last read at ${read.documentsLeg.observedAtUtc}: ${names.join(", ") || "none open"}.`;
});

export const bindDiscard = Effect.fnUntraced(function* <I>(
  config: DesktopHostConfigValue,
  operator: RevitOperatorService,
  ctx: BindContext,
  input: I,
  session: Incarnation,
  discards: boolean,
) {
  const bound = yield* bindControl(
    config,
    operator,
    ctx,
    input,
    session,
    discards ? "process-if-silent" : undefined,
    true,
  );
  if (bound.consumes.some((item) => item.kind === "census")) return bound;
  const openDocuments = yield* lastOpenDocuments(bound.prepared.target.process);
  return { ...bound, prepared: { ...bound.prepared, openDocuments } };
});

export const didNotClose = Effect.fnUntraced(function* (ctx: BindContext, process: NativeProcess) {
  const receipts = yield* ctx.readReceipts({}).pipe(
    Effect.tapCause((cause) => Effect.logWarning("Stop receipts are unreadable", cause)),
    Effect.catchCause(() => Effect.succeed([])),
  );
  const last = receipts.find(({ key, input }) => {
    if (key !== "instances.stop") return false;
    const { force, session } = commands[key].input.safeParse(input).data ?? {};
    return (
      force === false &&
      session?.process.pid === process.pid &&
      sameProcessStartUtc(session.process.processStartUtc, process.processStartUtc)
    );
  });
  if (!last || last.state === "unknown" || !("error" in last)) return false;
  return last.error.includes("session.stop-blocked") || last.error.includes("unsaved");
});

export const discardReceipt = (result: unknown, openDocuments?: string) => ({
  result: openDocuments ? { ...(result as object), openDocuments } : result,
});
