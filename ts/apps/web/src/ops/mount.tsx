import {
  actionReceiptSchema,
  actionStatusSchema,
  type ExecutionTarget,
  type opsData,
} from "@pe/agent-contracts";
import { nameOf, subjectCode } from "@pe/agent-contracts/subject-ref";
import { useMemo, useState } from "react";
import type { z } from "zod";
import { useList } from "@pe/kit/lang/list";
import { ListView } from "@pe/kit/lang/list";
import { Code, stringify } from "@pe/kit/lang/code";
import { Button } from "@pe/kit/lang/button";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { useHostValue } from "#/route/host-value";
import { PlainRoute } from "#/route/plain-route";
import { useRouteFields } from "#/route/route-fields";
import { useRouteSubject } from "#/route/route-subject";
import { useCommand } from "#/work/use-command";
import { browserWorkPorts } from "#/shell/work-feed-client";
import * as contracts from "./contract";
import { Operation } from "./workspace";
import { outputRenderers } from "./renderers";

/** The original receipt's controls: each takes the receipt in view and runs on the host. */
const receiptControls = ["action.read", "action.cancel"] as const;
const HOST: ExecutionTarget = { kind: "host" };
type Workspace = z.infer<typeof opsData>;

/**
 * /ops as a plain file route (ADR 0067, Contract 3). The operation is the subject (`?op=`), the
 * receipt in view is `?actionId=`; the catalog and receipts are one host reading, read again when a
 * command's receipt moves.
 */
export function OpsRoute() {
  const { page, target, search, set } = useRouteFields("ops");
  const reading = useHostValue(
    contracts.workspace,
    { actionId: page.actionId },
    target,
    (event) => event.kind === "command",
  );
  const data = reading.value;
  const operations = data?.catalog.operations;
  useRouteSubject("ops", search, {
    field: "op",
    noun: "operation",
    options: useMemo(
      () =>
        operations?.map((entry) => ({
          id: subjectCode({ keyKind: "name", key: [entry.key] }),
          label: entry.displayName ?? entry.key,
        })) ?? (data ? [] : null),
      [operations, data],
    ),
    chosen: page.op.kind === "ids" ? (page.op.ids[0] ?? null) : null,
    choose: (id) => set({ op: { kind: "ids", ids: [id] } }),
  });
  return (
    <PlainRoute
      route="ops"
      reading={reading}
      panes={{
        main: {
          busy: reading.loading,
          node: data ? (
            <OpsBody
              data={data}
              op={nameOf(page.op)}
              actionId={page.actionId}
              target={target}
              refusal={reading.loading ? "Reading..." : reading.error}
              onReceipt={(actionId) => set({ actionId })}
              onChanged={reading.refresh}
            />
          ) : null,
        },
      }}
    />
  );
}

function OpsBody({
  data,
  op,
  actionId,
  target,
  refusal,
  onReceipt,
  onChanged,
}: {
  data: Workspace;
  op: string;
  actionId: string;
  target: ExecutionTarget;
  /** Why a read cannot run now: the catalog is still being read, or was refused. */
  refusal: string | null;
  onReceipt: (id: string) => void;
  onChanged: () => void;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  // Receipt controls are not journaled commands: the send door picks their transport from the handle.
  const control = useCommand(browserWorkPorts.submit);
  const list = useList({
    items: actionStatusSchema.array().parse(data.receipts),
    keyOf: (row) => row.id,
    search: (row) => ({ text: [row.key, row.state, row.id] }),
    select: "single",
    onPick: (row) => onReceipt(row.id),
  });
  const receipt = actionReceiptSchema
      .array()
      .parse(data.receipt)
      .find((row) => row.id === actionId),
    Output = receipt ? outputRenderers[receipt.key] : undefined;
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-(--gutter) min-[1100px]:grid-cols-2">
      <Operation
        catalog={data.catalog}
        op={op}
        target={target}
        refusal={refusal}
        onRan={onChanged}
      />
      <div className="flex min-h-0 flex-col gap-(--gutter)">
        <ListView
          list={list}
          aria-label="Operation receipts"
          empty={{
            message: "No receipts",
            exit: "Run a semantic command to create a receipt",
          }}
          row={(row) => ({ label: row.key, meta: row.state, sub: row.startedAt, title: row.id })}
        />
        {failure && <OutcomeLine kind="refused" label="Receipt control refused" says={failure} />}
        {receipt ? (
          <>
            <p>
              {receipt.key} / {receipt.state}
            </p>
            {Output && "result" in receipt ? (
              <Output data={receipt.result} opKey={receipt.key} request={receipt.input} />
            ) : null}
            <Code code={stringify(receipt)} lang="json" />
            {receiptControls.map((key) => (
              <Button
                kind="quiet"
                key={key}
                label={key}
                busy={control.pending}
                onClick={() =>
                  void control.run({ key }, HOST, { id: receipt.id }).then((outcome) => {
                    setFailure(outcome.kind === "failed" ? outcome.error : null);
                    onChanged();
                  })
                }
              >
                {key}
              </Button>
            ))}
          </>
        ) : (
          <p>Choose an action receipt</p>
        )}
      </div>
    </div>
  );
}
