import type { ExecutionTarget } from "@pe/host-contracts/agent";
import { useMemo } from "react";
import { useRouterState } from "@tanstack/react-router";
import { Code, stringify } from "@pe/ui/editor";
import { List, Scroll, useCollection } from "@pe/ui/list";
import { ArtifactFrame } from "@pe/ui/pane";
import { Button, Empty, OutcomeLine } from "@pe/ui/write";
import { explicitPeClient } from "#/host/pe-client";
import { useAddressVisit } from "#/route/url";
import { useRead } from "#/work/use-read";
import { PlainRoute } from "#/route/plain-route";
import { usePlace } from "#/frame/navigation";
import { submitCommand, useCommand } from "#/work/use-command";
import * as contracts from "@pe/host-contracts/agent/reads/ops";
import { Operation } from "./workspace";
import { outputRenderers } from "./renderers";

/** The original receipt's controls: each takes the receipt in view and runs on the host. */
const receiptControls = ["action.read", "action.cancel"] as const;
const HOST: ExecutionTarget = { kind: "host" };

/**
 * /ops as a plain file route (ADR 0067, Contract 3). The operation is the subject (`?op=`), the
 * receipt in view is `?actionId=`; the catalog and receipts are one host reading, read again when a
 * command's receipt moves.
 */
export function OpsRoute() {
  const place = usePlace("ops");
  const target = place.target ?? HOST;
  const visit = useAddressVisit();
  const query = new URLSearchParams(
    useRouterState({ select: (state) => state.location.searchStr }),
  );
  // A checkpoint has no editable Place. Keep the receipt selection in its address.
  const at = query.get("at");
  const actionId = at ? (query.get("actionId") ?? "") : place.page.actionId;
  // The host catalog and journal stay current, outside the recorded document's answers.
  const reading = useRead(
    contracts.workspace,
    { actionId },
    at ? { target: HOST, client: explicitPeClient } : { target },
  );
  const data = reading.data;
  const receipts = useMemo(
    () => data?.receipts.map((item) => ({ key: item.id, item })) ?? [],
    [data?.receipts],
  );
  const list = useCollection({
    nodes: receipts,
    text: (row) => `${row.key} ${row.state} ${row.id}`,
    selection: "one",
    selected: useMemo(() => new Set(actionId ? [actionId] : []), [actionId]),
    onPick: (id) => {
      if (!at) return place.patch({ actionId: id });
      query.set("actionId", id);
      place.historyAddress.view(query, visit());
    },
  });
  const receipt = data?.receipt.find((row) => row.id === actionId);
  const Output = receipt ? outputRenderers[receipt.key] : undefined;
  const loading = reading.status === "loading";
  const node = data ? (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-gutter min-[1100px]:grid-cols-2">
      {at ? (
        <p>Receipts show current status. Return to live Ops to choose and run an operation.</p>
      ) : (
        <Operation
          catalog={data.catalog}
          place={place}
          target={target}
          refusal={loading ? "Reading..." : reading.error}
          onRan={reading.refresh}
        />
      )}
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
            <ReceiptControls key={receipt.id} id={receipt.id} refresh={reading.refresh} />
          </>
        ) : (
          <p>Choose an action receipt</p>
        )}
      </div>
    </div>
  ) : null;
  return (
    <PlainRoute
      route="ops"
      reading={{ value: data, error: reading.error, loading }}
      panes={{ main: { busy: loading, node } }}
    />
  );
}

function ReceiptControls({ id, refresh }: { id: string; refresh: () => void }) {
  const control = useCommand(submitCommand);
  const failure = control.outcome?.kind === "failed" ? control.outcome.error : null;
  return (
    <div className="flex min-h-row items-center gap-1">
      {receiptControls.map((key) => (
        <Button
          kind="quiet"
          key={key}
          label={key}
          busy={control.pending}
          onPress={() => void control.run({ key }, HOST, { id }).then(refresh)}
        />
      ))}
      {failure && <OutcomeLine kind="refused" text={`Receipt control refused: ${failure}`} />}
    </div>
  );
}
