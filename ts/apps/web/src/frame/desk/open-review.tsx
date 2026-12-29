import { useEffect, useState } from "react";
import type { OpenPlan } from "@pe/host-contracts/agent";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@pe/ui/tactile";
import { Button, Switch, Switcher } from "@pe/ui/write";
import { choicesOf, readOpenPlan, type OpenAsk, type useRevitLaunch } from "./model";

export function OpenReview({
  launch: { ask, setAsk, open, refusal },
}: {
  launch: ReturnType<typeof useRevitLaunch>;
}) {
  return (
    <Dialog open={!!ask} onOpenChange={(next) => !next && setAsk(null)}>
      {ask && (
        <DialogContent className="grid gap-gutter" style={{ inlineSize: "min(36rem, 92vw)" }}>
          <DialogTitle>Open {ask.title}</DialogTitle>
          <Review ask={ask} open={open} blocked={refusal} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function Review({
  ask: initial,
  open,
  blocked,
}: {
  blocked: string | null;
  ask: OpenAsk;
  open: ReturnType<typeof useRevitLaunch>["open"];
}) {
  const [ask, setOptions] = useState(initial);
  const choices = choicesOf(ask);
  const [choice, choose] = useState(ask.choice ?? choices[0]?.value);
  const [read, setRead] = useState<{ plan?: OpenPlan; refusal?: string }>({});
  useEffect(() => {
    let current = true;
    setRead({});
    readOpenPlan(ask, choice).then(
      (answer) => current && setRead(answer),
      (error: unknown) => current && setRead({ refusal: String(error) }),
    );
    return () => {
      current = false;
    };
  }, [ask, choice]);
  const { plan, refusal } = read;
  const refused = choice === ask.choice && ask.refused !== refusal ? ask.refused : undefined;
  return (
    <>
      {choices.length > 1 && (
        <div className="flex">
          <Switcher
            label={ask.cloud ? "Work never synchronized" : "Central model"}
            value={choice}
            options={choices}
            onChange={(next) => {
              setRead({});
              choose(next);
            }}
          />
        </div>
      )}
      <Switch
        label="Refuse if a link is missing"
        checked={!!ask.requireLinks}
        act={(requireLinks) => {
          setRead({});
          setOptions({ ...ask, requireLinks, refused: undefined });
        }}
      />
      {refused && <p role="alert">{refused}</p>}
      <p
        className="wrap-anywhere"
        data-open-plan={plan?.id}
        aria-busy={!plan && !refusal ? true : undefined}
      >
        {refusal ??
          (plan ? !refused?.endsWith(plan.says) && plan.says : "Asking what this will do…")}
      </p>
      <div className="flex flex-wrap justify-end gap-1">
        <DialogClose data-control="quiet" className="relative">
          cancel
        </DialogClose>
        <Button
          kind="commit"
          label={choice === "discard" ? "Discard and open" : "Open"}
          busy={!plan && !refusal}
          refusal={refusal ?? blocked}
          onPress={() => plan && open(ask, plan.id, choice)}
        />
      </div>
    </>
  );
}
