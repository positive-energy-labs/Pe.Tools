import {
  actionReceiptSchema,
  actionStatusSchema,
  type ExecutionTarget,
} from "@pe/host-contracts/agent";
import { nameOf, subjectCode } from "@pe/host-contracts/agent/subject-ref";
import { useMemo, useState } from "react";
import type { z } from "zod";
import { Code, stringify } from "@pe/ui/editor";
import { List, Scroll, useCollection } from "@pe/ui/list";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
import { useRead } from "#/work/use-read";
import { PlainRoute } from "#/route/plain-route";
import { usePlace } from "#/frame/navigation";
import { useRouteSubject } from "#/route/route-subject";
import { submitCommand, useCommand } from "#/work/use-command";
import * as contracts from "@pe/host-contracts/agent/reads/ops";
import { Operation } from "./workspace";
import { outputRenderers } from "./renderers";

/** The original receipt's controls: each takes the receipt in view and runs on the host. */
const receiptControls = ["action.read", "action.cancel"] as const;
const HOST: ExecutionTarget = { kind: "host" };
type Workspace = z.infer<typeof contracts.opsData>;

/**
 * /ops as a plain file route (ADR 0067, Contract 3). The operation is the subject (`?op=`), the
 * receipt in view is `?actionId=`; the catalog and receipts are one host reading, read again when a
 * command's receipt moves.
 */
export function OpsRoute() {
  const place = usePlace("ops");
  const { page, patch: set } = place;
  const target: ExecutionTarget = place.target ?? { kind: "host" };
  // The Place's own link text: the scope its subject is stated under (`useRouteSubject`).
  const search = new URLSearchParams(place.search).toString();
  const reading = useRead(contracts.workspace, { actionId: page.actionId }, { target });
  const data = reading.data;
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
      reading={{ value: reading.data, error: reading.error, loading: reading.status === "loading" }}
      panes={{
        main: {
          busy: reading.status === "loading",
          node: data ? (
            <OpsBody
              data={data}
              op={nameOf(page.op)}
              actionId={page.actionId}
              target={target}
              refusal={reading.status === "loading" ? "Reading..." : reading.error}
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
  const control = useCommand(submitCommand);
  const receipts = useMemo(
    () =>
      actionStatusSchema
        .array()
        .parse(data.receipts)
        .map((item) => ({ key: item.id, item })),
    [data.receipts],
  );
  const list = useCollection({
    nodes: receipts,
    text: (row) => `${row.key} ${row.state} ${row.id}`,
    selection: "one",
    selected: useMemo(() => new Set(actionId ? [actionId] : []), [actionId]),
    onPick: onReceipt,
  });
  const receipt = actionReceiptSchema
      .array()
      .parse(data.receipt)
      .find((row) => row.id === actionId),
    Output = receipt ? outputRenderers[receipt.key] : undefined;
  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-gutter min-[1100px]:grid-cols-2">
      <Operation
        catalog={data.catalog}
        op={op}
        target={target}
        refusal={refusal}
        onRan={onChanged}
      />
      <div className="flex min-h-0 flex-col gap-gutter">
        <Scroll className="max-h-80">
          <List
            of={list}
            label="Operation receipts"
            search
            empty={
              <Empty story="scope" exit="Run a semantic command to create a receipt">
                No receipts
              </Empty>
            }
            row={(row) => ({ title: row.key, meta: row.state, sub: row.startedAt })}
          />
        </Scroll>
        {receipt ? (
          <>
            <p className="text-title">
              {receipt.key} / {receipt.state}
            </p>
            {Output && "result" in receipt ? (
              <Output data={receipt.result} opKey={receipt.key} request={receipt.input} />
            ) : null}
            <ArtifactFrame>
              <Code code={stringify(receipt)} lang="json" title="receipt" />
            </ArtifactFrame>
            <div className="flex min-h-row items-center gap-1">
              {receiptControls.map((key) => (
                <Button
                  kind="quiet"
                  key={key}
                  label={key}
                  busy={control.pending}
                  onPress={() =>
                    void control.run({ key }, HOST, { id: receipt.id }).then((outcome) => {
                      setFailure(outcome.kind === "failed" ? outcome.error : null);
                      onChanged();
                    })
                  }
                />
              ))}
              {failure && (
                <OutcomeLine kind="refused" text={`Receipt control refused: ${failure}`} />
              )}
            </div>
          </>
        ) : (
          <p>Choose an action receipt</p>
        )}
      </div>
    </div>
  );
}
